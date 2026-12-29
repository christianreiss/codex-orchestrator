/** The rows of the sidebar, the same in the console and in Iris Chat. Every row starts with the same 36 px cell, so icons and names line up and stay put while it folds. */
export const sideRow = "relative flex min-h-(--nav-row) w-full items-center rounded-md text-left text-body outline-hidden transition-colors duration-operator focus-visible:ring-2 focus-visible:ring-ring";
export const sideCell = "grid h-(--nav-row) w-9 shrink-0 place-items-center";
export const sideHead = "flex h-(--nav-head) items-end px-2.5 pb-(--nav-gap) text-caption text-muted-foreground";
/** The row that slides behind the current entry (`slideIndicator`). */
export const sideMark = "pointer-events-none absolute left-0 top-0 -z-10 rounded-md bg-card opacity-0 shadow-panel transition-[transform,width,height,opacity] duration-200 ease-operator";
