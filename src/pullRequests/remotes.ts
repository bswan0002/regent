/**
 * Git remotes read as GitHub repositories (#807): which host a remote is on, which repository it
 * names, and which repository `gh` treats as a checkout's base. Pure functions.
 *
 * Ported from t3code at commit 73c1866 (MIT, see THIRD_PARTY_NOTICES.md):
 * `packages/source-control-github/src/server/gitHubRepositoryResolution.ts` (`parseFetchRemotes`,
 * `selectGitHubBaseRepository`, `resolveGitHubRepository`, `parseGitHubRepositorySelector`,
 * `gitHubApiHostForRemote`), `packages/source-control-github/src/shared/definition.ts`
 * (`isGitHubHost`, `recognizeRemote`), `packages/source-control-github/src/server/GitHubCredentials.ts`
 * (`isGitHubHost`, here `isApiHost`), `packages/source-control-core/src/shared/definition.ts`
 * (`parseGitRemoteHost`), and `packages/shared/src/git.ts` (`parseGitRemoteRepository`,
 * `normalizeGitRemoteUrl`).
 *
 * Deviation: t3code's remote parsing also canonicalizes IPv6 hosts and Windows paths, which no
 * GitHub remote uses; regent leaves them out.
 */

/** A git remote's host, as `parseGitRemoteHost` reads it. */
export interface GitRemoteHost {
  readonly remoteUrl: string;
  /** The host, with a port when an HTTPS remote names one. */
  readonly host: string;
  readonly hostname: string;
}

/** A GitHub repository: its API host, owner and name. */
export interface GitHubRepositoryLocator {
  readonly host: string;
  readonly owner: string;
  readonly name: string;
}

const SCP_REMOTE =
  /^(?:[^-@/\\:\s][^/\\:\s]*@)?([^@:/\\\s[\]]+):\/?((?:[^/\s]| )+(?:\/+(?:[^/\s]| )+)+)$/iu;

/** Whether `remoteUrl` is reached over SSH: an scp-style remote or an `ssh://` URL. */
const isSshRemoteUrl = (remoteUrl: string): boolean => {
  const trimmed = remoteUrl.trim();
  return trimmed.toLowerCase().startsWith("ssh://") || scpHost(trimmed) !== null;
};

const scpHost = (remote: string): string | null =>
  /^[a-z]+:\/\//iu.test(remote) || /^[a-z]:/iu.test(remote)
    ? null
    : (SCP_REMOTE.exec(remote)?.[1] ?? null);

/** The host a remote URL names, or null for one git could not reach a host with. */
export const parseGitRemoteHost = (remoteUrl: string): GitRemoteHost | null => {
  const trimmed = remoteUrl.trim();
  if (trimmed.length === 0) return null;
  let host: string;
  const scp = scpHost(trimmed);
  if (scp !== null) host = scp.toLowerCase();
  else {
    try {
      const url = new URL(trimmed);
      host = (url.protocol === "ssh:" ? url.hostname : url.host).toLowerCase();
    } catch {
      return null;
    }
  }
  if (host.length === 0) return null;
  let hostname: string;
  try {
    hostname = new URL(`https://${host}`).hostname.toLowerCase();
  } catch {
    hostname = host.replace(/:\d+$/u, "").toLowerCase();
  }
  return { remoteUrl: trimmed, host, hostname };
};

const stripGitSuffix = (path: string) => path.replace(/\.git\/*$/iu, "");

/** A remote's host and repository path, lower-cased, without `.git`; null when it names none. */
export const parseGitRemoteRepository = (
  value: string,
): { readonly host: string; readonly path: string } | null => {
  const trimmed = value.trim();
  if (/^(?:ssh|https?|git):\/\//iu.test(trimmed)) {
    try {
      const url = new URL(trimmed.toLowerCase());
      const segments = url.pathname
        .replace(/\/+$/u, "")
        .split("/")
        .filter((segment) => segment.length > 0);
      return url.hostname && segments.length > 1
        ? { host: url.hostname, path: stripGitSuffix(segments.join("/")).replace(/\/+$/u, "") }
        : null;
    } catch {
      return null;
    }
  }
  const scp = /^[a-z]:/iu.test(trimmed) ? null : SCP_REMOTE.exec(trimmed.toLowerCase());
  if (scp?.[1] === undefined || scp[2] === undefined) return null;
  return { host: scp[1], path: stripGitSuffix(scp[2].replace(/\/+/gu, "/")).replace(/\/+$/u, "") };
};

/** A remote as `host/owner/name`, lower-cased: how two remotes are compared. */
const normalizeGitRemoteUrl = (value: string): string => {
  const repository = parseGitRemoteRepository(value);
  return repository === null ? value.trim().toLowerCase() : `${repository.host}/${repository.path}`;
};

/** A repository's key, as the pull requests a remote's repository has are compared by. */
export const repositoryKeyFromRemote = normalizeGitRemoteUrl;

/** GitHub's own hosts, and any whose name has a `github` label, as an Enterprise Server's often does. */
const isGitHubHostname = (hostname: string): boolean => {
  const host = hostname.toLowerCase();
  return host === "github.com" || host.endsWith(".ghe.com") || host.split(".").includes("github");
};

const API_HOST =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?$/u;

/** API requests are built from the host text, so anything but a bare host could redirect them. */
export const isApiHost = (host: string): boolean => API_HOST.test(host);

// An additional dot is a real DNS host, never a github.com SSH alias.
const GITHUB_DOT_COM_SSH_ALIAS = /^github\.com-[a-z0-9_-]+$/u;

const apiHostForSshAlias = (host: string): string | null | undefined => {
  if (!host.includes(".")) return host.includes("github") ? "github.com" : null;
  return GITHUB_DOT_COM_SSH_ALIAS.test(host) ? "github.com" : undefined;
};

/**
 * The GitHub API host a remote is on: its own host when it is GitHub's or has a `github` label, and
 * github.com for an SSH alias of it (`github.com-work`). Null for a host not recognized by name; a
 * caller may still ask `gh` whether it knows the host (`refineUnknownRemote`).
 */
export const gitHubApiHostForRemote = (remoteUrl: string): string | null => {
  const remote = parseGitRemoteHost(remoteUrl);
  if (remote === null) return null;
  const parsed = URL.parse(`https://${remote.host}`);
  if (parsed === null) return null;
  const host = parsed.host.toLowerCase();
  if (isSshRemoteUrl(remoteUrl)) {
    const aliased = apiHostForSshAlias(host);
    if (aliased !== undefined) return aliased;
  }
  return isGitHubHostname(remote.hostname) ? host : null;
};

const apiHostForHint = (host: string, remotes: ReadonlyArray<{ readonly url: string }>) => {
  const normalized = host.toLowerCase();
  if (GITHUB_DOT_COM_SSH_ALIAS.test(normalized)) {
    const matching = remotes.filter(
      (remote) => normalizeGitRemoteUrl(remote.url).split("/")[0] === normalized,
    );
    // A hint carries no transport; an HTTPS remote or missing evidence must not select
    // the github.com endpoint and credentials for a dotted host.
    if (matching.length === 0 || matching.some((remote) => !isSshRemoteUrl(remote.url)))
      return normalized;
  }
  return apiHostForSshAlias(normalized) ?? normalized;
};

/** `git remote -v`'s fetch remotes. */
const parseFetchRemotes = (
  remotes: string,
): ReadonlyArray<{ readonly name: string; readonly url: string }> =>
  // Partial clones append the promisor filter, e.g. `(fetch) [blob:none]`.
  remotes
    .split("\n")
    .map((line) => /^(\S+)\s+(\S+)\s+\(fetch\)(?:\s+\[[^\]]+\])?$/u.exec(line.trim()))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => ({ name: match[1]!, url: match[2]! }));

/** gh priority: marked default, upstream/github/origin, sole remote. Null if ambiguous. */
const selectGitHubBaseRepository = (input: {
  readonly remotes: string;
  readonly resolved: string;
  readonly host: string;
}): { readonly owner: string; readonly name: string } | null => {
  const host = input.host.toLowerCase();
  const repositories = new Map<string, { readonly owner: string; readonly name: string }>();
  for (const remote of parseFetchRemotes(input.remotes)) {
    const [normalizedHost, owner, name, ...rest] = normalizeGitRemoteUrl(remote.url).split("/");
    const remoteHost =
      normalizedHost && isSshRemoteUrl(remote.url)
        ? (apiHostForSshAlias(normalizedHost) ?? normalizedHost)
        : normalizedHost;
    if (remoteHost !== host || !owner || !name || rest.length > 0) return null;
    repositories.set(remote.name, { owner, name });
  }
  const marks = input.resolved
    .split("\n")
    .map((line) => /^remote\.(.+)\.gh-resolved\s+(\S+)$/u.exec(line.trim()))
    .filter((match): match is RegExpExecArray => match !== null && repositories.has(match[1]!));
  if (marks.length > 1) return null;
  const [mark] = marks;
  if (mark) {
    if (mark[2] === "base") return repositories.get(mark[1]!) ?? null;
    const [owner, name, ...rest] = mark[2]!.toLowerCase().split("/");
    return owner && name && rest.length === 0 ? { owner, name } : null;
  }
  // gh ranks these names case-insensitively; a top-ranked tie has no defined winner.
  const score = (remoteName: string) =>
    ["origin", "github", "upstream"].indexOf(remoteName.toLowerCase()) + 1;
  const ranked = [...repositories.entries()].toSorted(
    ([left], [right]) => score(right) - score(left),
  );
  const [top, next] = ranked;
  return top !== undefined && (next === undefined || score(top[0]) > score(next[0]))
    ? top[1]
    : null;
};

/** The repository `gh` would act on in a checkout, from its remotes; host even without one. */
export const resolveGitHubRepository = (input: {
  readonly remotes: string;
  readonly resolved: string;
  readonly hostHint: string | undefined;
  readonly defaultHost: string;
}): { readonly host: string; readonly locator: GitHubRepositoryLocator | null } => {
  const fetchRemotes = parseFetchRemotes(input.remotes).map((remote) => ({
    ...remote,
    host: gitHubApiHostForRemote(remote.url),
  }));
  const host =
    (input.hostHint === undefined ? undefined : apiHostForHint(input.hostHint, fetchRemotes)) ??
    fetchRemotes.find((remote) => remote.name === "origin" && remote.host !== null)?.host ??
    fetchRemotes.find((remote) => remote.host !== null)?.host ??
    input.defaultHost;
  const selected = selectGitHubBaseRepository({
    remotes: input.remotes,
    resolved: input.resolved,
    host,
  });
  if (selected !== null) return { host, locator: { host, ...selected } };
  // Match gh's host-filtered priority: upstream, github, origin, then the first remote.
  const rank = (name: string) => ["upstream", "github", "origin"].indexOf(name.toLowerCase());
  const candidates = fetchRemotes
    .filter(
      (remote) =>
        remote.host === host ||
        (remote.host === null && normalizeGitRemoteUrl(remote.url).split("/")[0] === host),
    )
    .toSorted((left, right) => {
      const l = rank(left.name);
      const r = rank(right.name);
      return (l === -1 ? 99 : l) - (r === -1 ? 99 : r);
    });
  for (const remote of candidates) {
    const [owner, name, ...rest] = normalizeGitRemoteUrl(remote.url).split("/").slice(1);
    if (owner && name && rest.length === 0) return { host, locator: { host, owner, name } };
  }
  return { host, locator: null };
};

/** `owner/name`, `host/owner/name`, or a repository URL, as `GH_REPO` takes them. */
export const parseGitHubRepositorySelector = (
  selector: string,
  defaultHost: string,
): GitHubRepositoryLocator | null => {
  // Like gh, a clone URL's `.git` comes off the path, before any trailing slash, query or fragment.
  const trimmed = selector.trim();
  if (/^https?:\/\//iu.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const [owner, name, ...rest] = stripGitSuffix(url.pathname).split("/").filter(Boolean);
      return owner && name && rest.length === 0
        ? { host: url.host.toLowerCase(), owner, name }
        : null;
    } catch {
      return null;
    }
  }
  const parts = stripGitSuffix(trimmed).split("/").filter(Boolean);
  if (parts.length === 2) return { host: defaultHost, owner: parts[0]!, name: parts[1]! };
  const host = parts[0]?.toLowerCase();
  if (parts.length === 3 && host !== undefined && isApiHost(host))
    return { host, owner: parts[1]!, name: parts[2]! };
  return null;
};

/** A pull request URL's host, repository and number, or null when it is not one. */
export const parsePullRequestUrl = (
  value: string,
): {
  readonly host: string;
  readonly owner: string;
  readonly name: string;
  readonly number: number;
} | null => {
  const url = URL.parse(value.trim());
  if (url === null || (url.protocol !== "https:" && url.protocol !== "http:")) return null;
  const match = /^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)(?:\/.*)?$/u.exec(url.pathname);
  if (match === null) return null;
  return {
    host: url.host.toLowerCase(),
    owner: match[1]!,
    name: match[2]!,
    number: Number(match[3]),
  };
};

/** The key of the repository a pull request URL is in, as `repositoryKeyFromRemote` spells it. */
export const pullRequestRepositoryKey = (url: string): string | null => {
  const parsed = parsePullRequestUrl(url);
  return parsed === null
    ? null
    : repositoryKeyFromRemote(`https://${parsed.host}/${parsed.owner}/${parsed.name}`);
};
