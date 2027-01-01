import { SessionRejected } from "./session";

/** Distinguish a rejected optional lookup from a rejected account session.
 * @param path - Original authenticated request route.
 * @param error - Failure from the request or its response.
 * @param session - Captured grant, cookie verifier and selection fence.
 * @param session.csrf - Original grant from the verified cookie.
 * @param session.verify - Liveness-bounded cookie recheck.
 * @param session.guard - Detect a changed selection before and after rechecking.
 */
export async function checkNameLookupRejection(
  path: string,
  error: unknown,
  session: { csrf: string; verify: () => Promise<string>; guard: () => void },
) {
  if (
    (path !== "/v2/folders/names" && path !== "/v2/tags/names") ||
    !(error instanceof SessionRejected)
  )
    return;
  // Remounting after an endpoint-only rejection would repeat this lookup.
  session.guard();
  const live = await session.verify().catch(() => undefined);
  session.guard();
  if (live === session.csrf) {
    const title = path === "/v2/tags/names" ? "Tag" : "Folder";
    throw Error(title + " names are unavailable.", { cause: error });
  }
}
