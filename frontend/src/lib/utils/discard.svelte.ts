/**
 * The one question before unsaved work goes: a sheet that closes, or a page that is left. The shell shows it
 * (`DiscardQuestion`), so the browser's own box appears only where no page can draw one: when the tab closes.
 */
import { goto, type BeforeNavigate } from "$app/navigation";

type Question = { title: string; answer: (discard: boolean) => void };
let question = $state.raw<Question | null>(null);
let latest = $state.raw<Question | null>(null);

/** What the shell asks right now, and the question it asked last: its box still shows that one while it fades out. */
export const discardQuestion = {
  get current(): Question | null { return question; },
  get latest(): Question | null { return latest; },
};

/** Resolves to true for "Discard", to false for "Keep editing". */
export function askDiscard(title: string): Promise<boolean> {
  question?.answer(false);
  return new Promise((resolve) => {
    question = latest = { title, answer: (discard) => { question = null; resolve(discard); } };
  });
}

/** The navigation the open question is about: several drafts on one page ask once. */
let asked: BeforeNavigate | null = null;
/** Where the operator chose to go although something is unsaved. */
let agreed = $state<string | null>(null);
const forget = () => { agreed = null; };
export const leavingAgreed = (): boolean => agreed !== null;

/** The address a list filter is writing right now: that leaves nothing, so no draft on the page asks about it. */
let written: string | null = null;
export async function writeAddress(url: URL): Promise<void> {
  written = url.href;
  try { await goto(url, { replace: true, reset: false }); } finally { if (written === url.href) written = null; }
}

/** Holds a navigation until the operator has answered, then carries it out. */
export function holdNavigation(navigation: BeforeNavigate): void {
  const to = navigation.to?.url;
  if (to && to.href === written) return;
  if (to && to.href === agreed) { navigation.complete.then(forget, forget); return; }
  navigation.cancel();
  if (navigation.type === "leave" || !to || asked === navigation) return;
  asked = navigation;
  void askDiscard("Leave without saving your changes?").then((discard) => {
    if (asked === navigation) asked = null;
    if (!discard) return;
    agreed = to.href;
    if (navigation.type === "popstate") history.go(navigation.delta);
    else if (navigation.willUnload) window.location.assign(to);
    else goto(to, { reset: navigation.from?.url.pathname !== to.pathname }).then(forget, forget);
  });
}
