import type { APIMessageTopLevelComponent } from "discord-api-types/v10";
import { ThumbnailSize } from "discord-api-types/v10";

import {
  sectionComponent,
  textDisplayComponent,
  thumbnailComponent,
} from "../../lib/components/builders.js";
import { COMPONENTS_V2_FLAG } from "../../lib/components/constants.js";
import type { SpotifyTrack } from "./activity.js";

export type NowPlayingEmbedContent = {
  title: string;
  description: string;
};

/**
 * Payload sent to Discord for a now-playing or stopped message. Now-playing
 * cards are Components V2; stopped notices stay legacy embeds. Editing an
 * old embed message to the V2 card passes `embeds: []` plus the V2 flag so
 * the legacy embed is replaced in place — no orphaned card, no duplicate.
 */
export type NowPlayingMessagePayload =
  | { embeds: NowPlayingEmbedContent[] }
  | { components: APIMessageTopLevelComponent[]; flags: number; embeds: [] };

export type NowPlayingListener = {
  userId: string;
  displayName: string;
};

/**
 * Shared card-token schema between the formatter (writer) and the
 * locator (reader). The token lives in its OWN top-level TextDisplay at
 * a fixed position — never inside headings, track text, or nested
 * components — so reconciliation can verify content AND position by
 * exact equality instead of substring matching arbitrary message text.
 */
export const CARD_TOKEN_COMPONENT_INDEX = 1;
const CARD_TOKEN_DISPLAY_PREFIX = "-# ";

export function cardTokenDisplayContent(cardToken: string): string {
  return `${CARD_TOKEN_DISPLAY_PREFIX}${cardToken}`;
}

const SPOTIFY_TRACK_ID_PATTERN = /^[0-9A-Za-z]{22}$/;
const SPOTIFY_TRACK_URL_PREFIX = "https://open.spotify.com/track/";

function spotifyTrackUrl(trackId: string | null): string | null {
  if (!trackId || !SPOTIFY_TRACK_ID_PATTERN.test(trackId)) {
    return null;
  }
  return `${SPOTIFY_TRACK_URL_PREFIX}${trackId}`;
}

function escapeMarkdownLinkText(text: string): string {
  return text.replace(/([\\[\]])/g, "\\$1");
}

/**
 * V2 now-playing card: listener heading, then a Section whose text displays
 * carry the track title (linked to Spotify when the track id is valid),
 * artist, and album, with the resolved album art as a Medium Responsive
 * thumbnail accessory. Missing/untrusted art yields an image-less card —
 * never a placeholder or unrelated image.
 */
export function formatNowPlayingCard(
  track: SpotifyTrack,
  listener: NowPlayingListener,
  cardToken: string,
): NowPlayingMessagePayload {
  const trackUrl = spotifyTrackUrl(track.trackId);
  const titleText = trackUrl
    ? `[**${escapeMarkdownLinkText(track.title)}**](${trackUrl})`
    : `**${track.title}**`;
  const lines = [titleText, track.artist];
  if (track.album) {
    lines.push(`*${track.album}*`);
  }
  const body = textDisplayComponent(lines.join("\n"));
  const components: APIMessageTopLevelComponent[] = [
    textDisplayComponent(`**${listener.displayName}** は今これを聴いています`),
    // Correlation trace for orphan reconciliation: unique per send
    // attempt, independent of display name and track. Rendered as
    // subtext so it stays unobtrusive while remaining machine-readable.
    // MUST stay at CARD_TOKEN_COMPONENT_INDEX — the locator verifies
    // position and exact content.
    textDisplayComponent(cardTokenDisplayContent(cardToken)),
  ];
  if (track.artworkUrl) {
    components.push(
      sectionComponent({
        components: [body],
        accessory: thumbnailComponent({
          url: track.artworkUrl,
          size: ThumbnailSize.MediumResponsive,
          description: track.album ?? track.title,
        }),
      }),
    );
  } else {
    components.push(body);
  }
  return { components, flags: COMPONENTS_V2_FLAG, embeds: [] };
}

export type StopReason = "ended" | "stale" | "left";

export function formatStoppedEmbed(
  listener: NowPlayingListener,
  reason: StopReason,
): NowPlayingEmbedContent {
  const title = `${listener.displayName} は再生を停止しました`;
  let description = "再生停止を検知しました。";
  if (reason === "stale") {
    description = "最終更新から時間が経過したため表示を解除しました。";
  } else if (reason === "left") {
    description = "サーバ退出のため表示を解除しました。";
  }
  return { title, description };
}
