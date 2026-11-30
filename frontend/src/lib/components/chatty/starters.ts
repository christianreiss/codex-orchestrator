/**
 * Page questions for Chatty's empty conversation. The server has the same list
 * (pageStarters in api/src/services/chatty/needs-you.ts); both assert the shared
 * fixture api/test/fixtures/chatty-page-starters.json, so they never drift. The
 * panel renders this list itself: page questions need no request and never
 * disappear while the Needs-you rows are re-read.
 */
export function pageQuestions(page: string | undefined, kind: string | undefined): string[] {
  switch (kind) {
    case "host": return ["Explain this host's current state", "Which engines can this host use?"];
    case "project": return ["Summarize this project's board", "What changed in this project recently?"];
    case "skill": return ["Explain what this skill does"];
    case "workflow": return ["Explain what this workflow does", "How did its recent runs go?"];
    case "workflow_run": return ["Where does this run stand?", "Is anything blocking this run?"];
    case "account": return ["How much quota is left on this account?"];
  }
  switch (page) {
    case "hosts": return ["Which hosts need attention?", "Which hosts have not checked in lately?"];
    case "accounts": return ["How much quota is left on each engine?", "Which accounts need a new login?"];
    case "workflows": return ["Which workflow runs need attention?"];
    case "settings": return ["What do Chatty's settings control?"];
    case "agents": return ["Which agents are waiting on me?"];
    default: return ["How much quota is left on each engine?", "What changed in the fleet today?"];
  }
}
