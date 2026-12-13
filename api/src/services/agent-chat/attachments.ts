import { ownerRuntimeFor, type OwnerMutationContext } from '../../control-plane/state/runtime.js';
import { OwnedChatAttachments, attachmentConversation, assertAttachmentConversation } from './attachments-owned.js';
import { stageUpdate } from '../../control-plane/state/rows.js';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { and, eq, inArray } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { agentChatAttachments } from '../../db/schema.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../http/errors.js';
import { decrypt } from '../../security/secret-box.js';
import type { Keyring } from '../../security/keyring.js';
import { CHAT_LIMITS, type ChatMetadata } from './contracts.js';

type ChatDb = Pick<Database, 'select' | 'update' | 'insert'>;
export class ChatAttachments {
  constructor(
    private db: Database,
    private keyring: Keyring,
    private root: string,
  ) {}
  limits() {
    return {
      ...CHAT_LIMITS,
      max_file_bytes: this.setting('AGENT_CHAT_MAX_FILE_BYTES', CHAT_LIMITS.max_file_bytes),
      max_total_bytes: this.setting('AGENT_CHAT_MAX_TOTAL_BYTES', CHAT_LIMITS.max_total_bytes),
    };
  }
  private setting(key: string, fallback: number) {
    const n = Number(process.env[key]);
    return Number.isSafeInteger(n) && n > 0 ? n : fallback;
  }
  directory(id: string) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ValidationError('Invalid attachment ID');
    return join(this.root, 'agent-chat', id);
  }
  path(id: string) {
    return join(this.directory(id), 'original');
  }
  async conversationKey(id: string, db: ChatDb = this.db) {
    const owner=ownerRuntimeFor(db);owner.assertOwner();return attachmentConversation(owner.state.snapshot(),id);
  }
  private async session(id: string, db: ChatDb = this.db) {
    const owner=ownerRuntimeFor(db);owner.assertOwner();return assertAttachmentConversation(owner.state.snapshot(),id);
  }
  async create(sessionId: string, owner: string, input: unknown) {
    return new OwnedChatAttachments(this.db,this.keyring,this).create(sessionId,owner,input);
  }
  async put(sessionId: string, owner: string, id: string, offset: number, encoded: string) {
    return new OwnedChatAttachments(this.db,this.keyring,this).put(sessionId,owner,id,offset,encoded);
  }
  async seal(sessionId: string, owner: string, id: string) {
    return new OwnedChatAttachments(this.db,this.keyring,this).seal(sessionId,owner,id);
  }
  async assertReadableDraft(sessionId: string, id: string, owner: string) {
    const runtime=ownerRuntimeFor(this.db);runtime.assertOwner();const row=runtime.state.snapshot().table('agentChatAttachments').get(id);if(!row||row.sessionId!==sessionId||row.status==='retired'||row.status!=='linked'&&row.owner!==owner)throw new NotFoundError('Attachment not found');return;
  }
  async info(sessionId: string, id: string) {
    sessionId = await this.conversationKey(sessionId);
    await this.session(sessionId);
    const runtime=ownerRuntimeFor(this.db),current=runtime.state.snapshot().table('agentChatAttachments').get(id);
    if((!current||current.sessionId!==sessionId||current.status==='retired'))throw new NotFoundError('Attachment not found');
    const [row] = await this.db
      .select()
      .from(agentChatAttachments)
      .where(and(eq(agentChatAttachments.id, id), eq(agentChatAttachments.sessionId, sessionId)))
      .limit(1);
    if (!row) throw new NotFoundError('Attachment not found');
    runtime.assertOwner();const latest=runtime.state.snapshot().table('agentChatAttachments').get(id);if(!latest||latest.status==='retired'||latest.sessionId!==sessionId)throw new NotFoundError('Attachment not found');Object.assign(row,latest);
    const meta = JSON.parse(decrypt(row.metadataEnc, this.keyring)) as Record<string, unknown>;
    let processing: unknown =
      /^(audio|video)\//.test(String(meta.mime_type)) && row.status !== 'uploading'
        ? { state: 'queued' }
        : null;
    try {
      processing = JSON.parse(await readFile(join(this.directory(id), 'processing.json'), 'utf8'));
    } catch {
      /* Worker has not published a result yet. */
    }
    return {
      id: row.id,
      name: meta.name,
      mime_type: meta.mime_type,
      size_bytes: row.sizeBytes,
      uploaded_bytes: row.uploadedBytes,
      sha256: row.sha256,
      status: row.status,
      processing,
    };
  }
  async download(sessionId: string, id: string, variant = 'original') {
    const info = await this.info(sessionId, id);
    if (!['ready', 'linked'].includes(String(info.status)))
      throw new ConflictError('Attachment is not ready');
    if (!/^(original|transcript\.json|frame-\d{2}\.jpg)$/.test(variant))
      throw new ValidationError('Invalid attachment variant');
    const path = join(this.directory(id), variant);
    try {
      await stat(path);
    } catch {
      throw new NotFoundError('Attachment output not available');
    }
    return {
      ...info,
      path,
      mime_type:
        variant === 'original'
          ? String(info.mime_type)
          : variant.endsWith('.jpg')
            ? 'image/jpeg'
            : 'application/json',
    };
  }
  async discard(sessionId: string, owner: string, id: string) {
    return new OwnedChatAttachments(this.db,this.keyring,this).discard(sessionId,owner,id);
  }
  async linkOwned(ctx:OwnerMutationContext,sessionId:string,metadata:ChatMetadata,owner?:string) {
    const originalSessionId=sessionId;
    sessionId=ctx.draft.table('hostDaemonPortalBindings').get(sessionId)?.daemonSessionId??sessionId;
    if(owner?.startsWith('agent:'))owner='agent:'+sessionId;
    if(metadata.reply_to){const {agentEvents}=await import('../../db/schema.js');const conversationIds=[originalSessionId,...ctx.draft.table('hostDaemonPortalBindings').all().filter(b=>b.daemonSessionId===sessionId).map(b=>b.portalSessionId)];const [event]=await this.db.select({id:agentEvents.id}).from(agentEvents).where(and(inArray(agentEvents.sessionId,conversationIds),eq(agentEvents.id,metadata.reply_to))).limit(1);if(!event)throw new ValidationError('Reply target is outside this conversation');}
    const ids=[...new Set(metadata.attachments??[])],rows=ids.map(id=>ctx.draft.table('agentChatAttachments').get(id));
    if(rows.some(row=>!row||row.sessionId!==sessionId||!['ready','linked'].includes(row.status)||(owner&&row.owner!==owner)))throw new ForbiddenError('Attachment is unavailable or belongs to another sender');
    if(rows.reduce((sum,row)=>sum+(row?.sizeBytes??0),0)>this.limits().max_total_bytes)throw new ValidationError('Attachments exceed total limit');
    for(const row of rows)if(row!.status!=='linked')stageUpdate(ctx,'agentChatAttachments',row!.id,{status:'linked'});
  }
}
