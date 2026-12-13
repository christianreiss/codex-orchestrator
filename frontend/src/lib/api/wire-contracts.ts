/**
 * Compile-time checks that the console's wire types still fit the server's.
 *
 * `svelte-check` (part of `npm run check`) fails here when the API renames, retypes or removes a
 * field of a response the console reads. Only import-free API files can be used: `import type`
 * is erased from the bundle, but the checker follows the file's own imports into the API tree,
 * which the console's CI job does not install. A response type that still lives in a file with
 * runtime imports (hosts, quota pace) must be moved into an import-free file before it can be
 * listed here.
 *
 * Topology is the server's own type (`topology.ts` aliases it); accounts are the console's richer
 * `ProviderAccount`, which must stay assignable to the row the shared rules read.
 */
import type { AccountRow } from "../../../../api/src/services/account-view.ts";
import type { ProviderAccount } from "./accounts";

type Assert<T extends true> = T;

export type ProviderAccountFitsServerRow = Assert<ProviderAccount extends AccountRow ? true : false>;
