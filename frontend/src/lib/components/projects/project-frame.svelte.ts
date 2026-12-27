/** What a project's tab hands to the frame around it: its one action for the header, its extra menu items, and whether it fills the panel. */
import { getContext, setContext, type Snippet } from "svelte";

class ProjectFrame {
  action = $state.raw<Snippet>();
  /** Items the tab adds to the More menu. */
  menu = $state.raw<Snippet>();
  /** The tab is a workspace: it takes the panel's height and scrolls inside itself. */
  fills = $state(false);
}

const KEY = Symbol("project-frame");
export const provideProjectFrame = (): ProjectFrame => setContext(KEY, new ProjectFrame());
export const useProjectFrame = (): ProjectFrame => getContext<ProjectFrame>(KEY);
