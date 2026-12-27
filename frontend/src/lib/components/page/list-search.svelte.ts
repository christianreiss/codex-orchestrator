/**
 * What the page's control row is searching for, so that a list without a match names the word instead of only
 * saying that nothing was found (`StateBlock`, INT-7). A page has one control row; a row in a sheet over the
 * page speaks for the sheet while it is open.
 */
let rows = $state.raw<readonly { term: string }[]>([]);

export const listSearch = {
  get term(): string { return rows.at(-1)?.term ?? ""; },
};

/** Reports a control row's word while the row is on screen; the result takes it back. */
export function showSearch(term: string): () => void {
  const row = { term: term.trim() };
  rows = [...rows, row];
  return () => { rows = rows.filter((other) => other !== row); };
}
