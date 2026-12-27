/** The four switches that apply to every project: where each is stored and what it means for agents. */
import {
  fetchBoardState, fetchChangelogState, fetchProjectsState, fetchSlopState, projectKeys,
  setBoardEnabled, setChangelogEnabled, setSlopEnabled, updateProjectsState,
} from "#lib/api/projects.ts";

export type ProjectModule = "coordination" | "board" | "slop" | "changelog";

interface ModuleState { enabled: boolean; cards?: number; claimed?: number; jobs?: number }
interface ModuleSpec {
  label: string;
  /** The switch's accessible name. */
  name: string;
  id: string;
  key: readonly unknown[];
  load: () => Promise<ModuleState>;
  save: (enabled: boolean) => Promise<unknown>;
  /** One line under the name, for what is true right now. */
  on: (state: ModuleState) => string;
  off: string;
  /** What switching it off does, behind the info mark. */
  info: string;
  /** What failed, and its retry button. */
  unavailable: string;
  retry: string;
  /** The notice on the module's own page while it is off. The board's page is closed then and says so itself. */
  notice?: { title: string; description: string };
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export const PROJECT_MODULES: Record<ProjectModule, ModuleSpec> = {
  coordination: {
    label: "Project coordination", name: "Enable project coordination", id: "project-coordination-enabled",
    key: projectKeys.state, load: fetchProjectsState, save: updateProjectsState,
    on: () => "Agents know about projects and how to work in them.",
    off: "Agents are not told about projects and get no board.",
    info: "Without it agents lose the coco Skill, the project instructions and the board. The other project tools still answer an agent that calls them. Everything stays readable here.",
    unavailable: "Could not load the project coordination state", retry: "Retry coordination state",
    notice: { title: "Project coordination is off", description: "Agents are not told about projects, and none can be created here. Everything stays readable." },
  },
  board: {
    label: "Board", name: "Project board", id: "project-board-enabled",
    key: projectKeys.boardState, load: fetchBoardState, save: setBoardEnabled,
    on: ({ cards = 0, claimed = 0 }) => (cards ? `${plural(cards, "card")}, ${claimed} currently held` : "Agents claim, move and release cards."),
    off: "Agents get no cards. Todos keep working either way.",
    info: "Without it the board's agent tools are gone and its page says so. Cards, questions and leases are kept; todos are a view of the same cards.",
    unavailable: "Could not load the board state", retry: "Retry board state",
  },
  slop: {
    label: "Design review", name: "Design review", id: "slop-jobs-enabled",
    key: projectKeys.slopState, load: fetchSlopState, save: setSlopEnabled,
    on: ({ jobs = 0 }) => (jobs ? `${plural(jobs, "review")} open` : "Agents have their UI work reviewed."),
    off: "Agents cannot create review jobs.",
    info: "Without it the slop_job_* tools and their instructions are withheld from agents. Existing jobs stay readable until they expire.",
    unavailable: "Could not load the design review state", retry: "Retry design review state",
    notice: { title: "Design review is off", description: "Agents cannot create review jobs. Existing jobs stay readable until they expire." },
  },
  changelog: {
    label: "Changelog", name: "Changelog", id: "project-changelog-enabled",
    key: projectKeys.changelogState, load: fetchChangelogState, save: setChangelogEnabled,
    on: () => "Agents write down what changed and why.",
    off: "Agents cannot add entries.",
    info: "Without it the project_changelog_* tools and their instructions are withheld from agents. Entries stay readable and editable here.",
    unavailable: "Could not load the changelog state", retry: "Retry changelog state",
    notice: { title: "The changelog is off", description: "Agents cannot add entries. Existing entries stay readable." },
  },
};
