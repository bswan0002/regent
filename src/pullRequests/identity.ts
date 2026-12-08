/**
 * A checkout's verified head identity (#792): which GitHub repository its branch is pushed to, under
 * which ref, and which repository its pull requests target. Read from the checkout's own git config
 * each refresh, so a renamed branch, a moved remote, or a checkout on another branch is seen.
 *
 * Prior art: t3code resolves the upstream ref, the remotes, and the head repository from the
 * checkout before it trusts a pull request (`GitManager.ts`, branch identity, commit 73c1866).
 * regent reads the same facts: the push remote (`branch.<b>.pushRemote`, then
 * `remote.pushDefault`), else the upstream's remote, else `origin`, for the head; the upstream's
 * ref when it is on that remote, else the branch's own name; and `upstream`, else `origin`, for
 * the base, as a fork's clone names them.
 */
import * as Effect from "effect/Effect";
import { git } from "../workspaces/git.ts";
import { type HeadIdentity, repoOfRemote } from "./pullRequests.ts";

const GIT_TIMEOUT_MS = 10_000;

const read = (cwd: string, args: ReadonlyArray<string>) =>
  git(cwd, args, GIT_TIMEOUT_MS).pipe(
    Effect.map((result) => result.stdout.trim()),
    Effect.orElseSucceed(() => undefined),
  );

/**
 * The identity of `branch` in the checkout at `path`, or undefined when it cannot be verified: the
 * checkout is missing, on another branch or detached, or its remotes are not on github.com.
 */
export const headIdentity = Effect.fn("identity.headIdentity")(function* (
  path: string,
  branch: string,
) {
  const head = yield* read(path, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (head !== branch) return undefined;
  const refs = yield* read(path, [
    "for-each-ref",
    "--format=%(upstream:remotename)%00%(upstream:remoteref)%00%(push:remotename)",
    `refs/heads/${branch}`,
  ]);
  if (refs === undefined || refs === "") return undefined;
  const [upstreamRemote = "", upstreamRef = "", pushRemote = ""] = refs.split("\u0000");
  const urls = new Map(
    ((yield* read(path, ["config", "--get-regexp", "^remote\\..*\\.url$"])) ?? "")
      .split("\n")
      .flatMap((line) => {
        const match = /^remote\.(.+)\.url (.+)$/u.exec(line.trim());
        return match === null ? [] : [[match[1]!, match[2]!] as const];
      }),
  );
  const headRemote = pushRemote || upstreamRemote || "origin";
  const headRef =
    upstreamRemote !== "" && headRemote === upstreamRemote && upstreamRef.startsWith("refs/heads/")
      ? upstreamRef.slice("refs/heads/".length)
      : branch;
  const baseRemote = urls.has("upstream") ? "upstream" : "origin";
  const headUrl = urls.get(headRemote);
  const baseUrl = urls.get(baseRemote);
  const headRepo = headUrl === undefined ? undefined : repoOfRemote(headUrl);
  const base = baseUrl === undefined ? undefined : repoOfRemote(baseUrl);
  if (headRepo === undefined || base === undefined || headRepo.host !== base.host) return undefined;
  return { base, headRepo: headRepo.repo, headRef } satisfies HeadIdentity;
});
