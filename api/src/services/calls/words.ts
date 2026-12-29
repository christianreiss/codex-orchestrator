/** What the server itself writes about a call, in the language of the call. */
import { languageOf } from '../chat/spoken.js';
import type { Call, CallOutcome } from './call.js';

const flat = (text: string) => text.replace(/\s+/g, ' ').trim();
const german = (call: Call) => languageOf([call.reason, call.opening, ...call.lines.map((line) => line.text)].join(' ')) === 'de';

/** A call nobody took becomes a question in the agent's chat. */
export function missedQuestion(call: Call): { question: string; summary: string } {
  const de = german(call), declined = call.outcome === 'declined';
  const head = de
    ? declined ? `${call.agent.name} hat angerufen, du hast abgelehnt.` : `${call.agent.name} hat angerufen und dich nicht erreicht.`
    : declined ? `${call.agent.name} called and you declined.` : `${call.agent.name} called and could not reach you.`;
  return { question: `${head}\n\n**${flat(call.reason)}**\n\n${call.opening.trim()}`, summary: `${de ? 'Verpasster Anruf' : 'Missed call'}: ${flat(call.reason)}` };
}

const ENDS: Partial<Record<CallOutcome, [de: string, en: string]>> = {
  agent_silent: ['Der Agent hat sich nicht mehr gemeldet.', 'The agent stopped answering.'],
  connection_lost: ['Die Verbindung ist abgerissen.', 'The connection broke off.'],
  too_long: ['Die Höchstdauer war erreicht.', 'It reached the longest time a call may take.'],
  voice_failed: ['Der Sprachdienst ist ausgefallen.', 'The voice service failed.'],
  stopped: ['Der Server hat ihn beendet.', 'The server ended it.'],
};

/** What was said, as one message of the agent's chat. No sound is kept. */
export function transcript(call: Call, operator: string): { text: string; summary: string } {
  const de = german(call), seconds = Math.max(0, Math.round(((call.endedAt ?? Date.now()) - (call.answeredAt ?? call.startedAt)) / 1000));
  const length = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')} min`;
  const end = call.outcome ? ENDS[call.outcome]?.[de ? 0 : 1] : undefined;
  const lines = call.lines.map((line) => `**${line.who === 'agent' ? call.agent.name : operator}:** ${flat(line.text)}`);
  return {
    text: [`**${de ? 'Anruf' : 'Call'}, ${length}:** ${flat(call.reason)}`, ...lines, ...(end ? [`_${end}_`] : [])].join('\n\n').slice(0, 30_000),
    summary: `${de ? 'Anruf' : 'Call'}, ${length}: ${flat(call.reason)}`,
  };
}

/** Words that came while the agent was not listening, as an ordinary message to it. */
export function spokenMessage(call: Call, heard: string): string {
  return `${heard}\n\n(${call.state === 'ended' ? 'Said at the end of your phone call; it is over.' : 'Said on your phone call. The line is still open: answer with call_say.'})`;
}
