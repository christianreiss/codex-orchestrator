/**
 * An info mark behind a name takes no width of its own (its margins cancel it), so it can never be the
 * thing that starts a new line; the name leaves it room at the right edge (`INFO_ROOM`).
 */
export const INFO_MARK =
  "-my-2 -mr-7.5 ml-0.5 min-h-7 min-w-7 justify-center align-middle text-muted-foreground hover:text-foreground pointer-coarse:-my-3 pointer-coarse:-ml-1.5 pointer-coarse:-mr-9.5";
export const INFO_ROOM = "pr-7.5 pointer-coarse:pr-9.5";
