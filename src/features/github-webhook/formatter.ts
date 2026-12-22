/**
 * Convert a subset of GitHub webhook payloads into Discord embed payloads.
 *
 * We only render events that the bot actually cares about:
 *
 * - `release.published`
 * - `pull_request.closed` (only when merged)
 * - `issues.opened`
 *
 * Anything else returns `null` so the caller can short-circuit and not
 * forward the message to Discord.
 */

type DiscordEmbedField = {
  name: string;
  value: string;
  inline?: boolean;
};

type DiscordEmbed = {
  title: string;
  url?: string;
  description?: string;
  color?: number;
  timestamp?: string;
  fields?: DiscordEmbedField[];
  footer?: { text: string };
  author?: { name: string; url?: string; icon_url?: string };
};

export type DiscordWebhookMessage = {
  embeds: DiscordEmbed[];
};

/**
 * Minimal shape we extract from a GitHub webhook payload. We accept
 * `unknown` from the wire and validate field-by-field, so a payload
 * that doesn't look like what we expect is rejected as unknown rather
 * than crashing the formatter.
 *
 * GitHub payloads carry additional wire fields we don't model; the index
 * signature keeps object literals with those fields assignable.
 */
export type GitHubReleasePayload = {
  action: string;
  release: {
    tag_name: string;
    name: string | null;
    body: string | null;
    html_url: string;
    author?: { login: string; html_url?: string; avatar_url?: string };
    published_at: string | null;
  };
  sender?: { login: string; html_url?: string; avatar_url?: string };
  [key: string]: unknown;
};

export type GitHubPullRequestPayload = {
  action: string;
  pull_request: {
    number: number;
    title: string;
    html_url: string;
    merged: boolean;
    merged_at: string | null;
    user: { login: string; html_url?: string; avatar_url?: string };
    body?: string | null;
  };
  [key: string]: unknown;
};

export type GitHubIssuesPayload = {
  action: string;
  issue: {
    number: number;
    title: string;
    html_url: string;
    body?: string | null;
    user: { login: string; html_url?: string; avatar_url?: string };
  };
  [key: string]: unknown;
};

const COLOR_RELEASE = 0x2ea44f; // green
const COLOR_PR_MERGED = 0x6f42c8; // purple
const COLOR_ISSUE_OPENED = 0x1f883d; // green-ish

function truncate(value: string, max = 1024): string {
  if (value.length <= max) {
    return value;
  }
  return `${value.slice(0, max - 3)}...`;
}

function shortBody(body: string | null | undefined): string {
  if (!body) {
    return "_No description provided._";
  }
  const stripped = body.replace(/\r\n/g, "\n").trim();
  return truncate(stripped || "_No description provided._", 600);
}

function buildRepoFooter(repoName: string): { text: string } {
  return { text: repoName };
}

function buildSenderAuthor(sender: { login: string; html_url?: string; avatar_url?: string }): {
  name: string;
  url?: string;
  icon_url?: string;
} {
  return {
    name: `@${sender.login}`,
    url: sender.html_url,
    icon_url: sender.avatar_url,
  };
}

export function formatReleaseEvent(payload: GitHubReleasePayload): DiscordWebhookMessage | null {
  if (payload.action !== "published") {
    return null;
  }

  const { release, sender } = payload;
  const repoName = repoFullName(payload);
  if (repoName === null) {
    return null;
  }
  const embed: DiscordEmbed = {
    title: `Release ${release.tag_name} published`,
    url: release.html_url,
    description: truncate(release.name ?? release.tag_name, 240),
    color: COLOR_RELEASE,
    timestamp: release.published_at ?? undefined,
    fields: [
      { name: "Repository", value: repoName, inline: true },
      { name: "Tag", value: release.tag_name, inline: true },
      { name: "Release notes", value: shortBody(release.body), inline: false },
    ],
    footer: buildRepoFooter(repoName),
  };

  if (sender) {
    embed.author = buildSenderAuthor(sender);
  }

  return { embeds: [embed] };
}

export function formatPullRequestEvent(
  payload: GitHubPullRequestPayload,
): DiscordWebhookMessage | null {
  if (payload.action !== "closed" || !payload.pull_request.merged) {
    return null;
  }

  const { pull_request: pr } = payload;
  const repoName = repoFullName(payload);
  if (repoName === null) {
    return null;
  }
  const embed: DiscordEmbed = {
    title: `PR #${pr.number} merged: ${truncate(pr.title, 200)}`,
    url: pr.html_url,
    description: shortBody(pr.body),
    color: COLOR_PR_MERGED,
    timestamp: pr.merged_at ?? undefined,
    fields: [
      { name: "Repository", value: repoName, inline: true },
      { name: "Author", value: `@${pr.user.login}`, inline: true },
    ],
    footer: buildRepoFooter(repoName),
  };

  return { embeds: [embed] };
}

export function formatIssueOpenedEvent(payload: GitHubIssuesPayload): DiscordWebhookMessage | null {
  if (payload.action !== "opened") {
    return null;
  }

  const { issue } = payload;
  const repoName = repoFullName(payload);
  if (repoName === null) {
    return null;
  }
  const embed: DiscordEmbed = {
    title: `Issue #${issue.number} opened: ${truncate(issue.title, 200)}`,
    url: issue.html_url,
    description: shortBody(issue.body),
    color: COLOR_ISSUE_OPENED,
    fields: [
      { name: "Repository", value: repoName, inline: true },
      { name: "Author", value: `@${issue.user.login}`, inline: true },
    ],
    footer: buildRepoFooter(repoName),
  };

  return { embeds: [embed] };
}

/**
 * Read the `owner/repo` name from the wire field owned by the GitHub
 * payload contract. Centralized here so the bracket access — which the
 * naming rules cannot express as an identifier — lives in one place.
 */
function repoFullName(payload: object): string | null {
  // biome-ignore lint/complexity/useLiteralKeys: the wire field name is owned by the GitHub payload contract
  const repo = (payload as Record<string, unknown>)["repository"];
  if (!repo || typeof repo !== "object") {
    return null;
  }
  const fullName = (repo as Record<string, unknown>).full_name;
  return typeof fullName === "string" ? fullName : null;
}

/**
 * Extract a stable `owner/repo` key from any payload that carries a
 * `repo.full_name` field. Returns `null` for payloads that don't
 * match any supported shape — used as the rate-limit bucket key.
 */
export function extractRepoKey(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  return repoFullName(payload);
}
