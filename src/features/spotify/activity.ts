import { ActivityType } from "discord.js";

const SPOTIFY_ACTIVITY_NAME = "Spotify";
const SPOTIFY_APPLICATION_ID = "spotify";

export type SpotifyActivityShape = {
  type: number;
  name?: string | null;
  applicationId?: string | null;
  details?: string | null;
  state?: string | null;
  syncId?: string | null;
  assets?: {
    largeText?: string | null;
    smallText?: string | null;
    largeImage?: string | null;
    smallImage?: string | null;
  } | null;
  timestamps?: {
    start?: number | null;
    end?: number | null;
  } | null;
};

export type SpotifyTrack = {
  title: string;
  artist: string;
  album: string | null;
  startedAtMs: number | null;
  endsAtMs: number | null;
  trackId: string | null;
  /** Resolved album-art URL, or `null` when no trusted asset is available. */
  artworkUrl: string | null;
};

const SPOTIFY_IMAGE_ID_PATTERN = /^[0-9A-Za-z]{1,64}$/;
const MEDIA_PROXY_IMAGE_PATTERN = /^external\/[A-Za-z0-9._~\-/?&=%]+$/;
const TRUSTED_IMAGE_HOSTS = new Set(["i.scdn.co", "media.discordapp.net", "cdn.discordapp.com"]);

/**
 * Resolve Discord's `assets.large_image` asset key into a fetchable image
 * URL, accepting only the officially documented asset forms:
 * - `spotify:{image_id}` → Spotify CDN (`https://i.scdn.co/image/{id}`,
 *   the same mapping discord.py uses for `Spotify.album_cover_url`)
 * - `mp:external/{path}` → Discord media proxy
 * - direct `https://` URLs on trusted Spotify/Discord CDN hosts
 * Anything else (arbitrary URLs, app asset ids, malformed values)
 * resolves to `null` so callers render an image-less card.
 */
export function resolveArtworkUrl(largeImage: string | null | undefined): string | null {
  const value = largeImage?.trim();
  if (!value) {
    return null;
  }
  if (value.startsWith("spotify:")) {
    const imageId = value.slice("spotify:".length);
    if (!SPOTIFY_IMAGE_ID_PATTERN.test(imageId)) {
      return null;
    }
    return `https://i.scdn.co/image/${imageId}`;
  }
  if (value.startsWith("mp:")) {
    const proxied = value.slice("mp:".length);
    if (!MEDIA_PROXY_IMAGE_PATTERN.test(proxied)) {
      return null;
    }
    return `https://media.discordapp.net/${proxied}`;
  }
  if (value.startsWith("https://")) {
    try {
      const url = new URL(value);
      if (url.protocol === "https:" && TRUSTED_IMAGE_HOSTS.has(url.hostname)) {
        return url.toString();
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function isSpotifyActivity(activity: SpotifyActivityShape | null | undefined): boolean {
  if (!activity) {
    return false;
  }
  if (activity.type !== ActivityType.Listening) {
    return false;
  }
  if (activity.applicationId === SPOTIFY_APPLICATION_ID) {
    return true;
  }
  return activity.name === SPOTIFY_ACTIVITY_NAME;
}

export function parseSpotifyActivity(
  activities: ReadonlyArray<SpotifyActivityShape | null | undefined> | null | undefined,
): SpotifyTrack | null {
  if (!activities) {
    return null;
  }
  for (const activity of activities) {
    if (isSpotifyActivity(activity) && activity) {
      const track = toSpotifyTrack(activity);
      if (track) {
        return track;
      }
    }
  }
  return null;
}

function toSpotifyTrack(activity: SpotifyActivityShape): SpotifyTrack | null {
  const title = activity.details?.trim();
  const artist = activity.state?.trim();
  if (!title || !artist) {
    return null;
  }
  const album = activity.assets?.largeText?.trim() ?? null;
  return {
    title,
    artist,
    album: album && album.length > 0 ? album : null,
    startedAtMs: numericTimestamp(activity.timestamps?.start),
    endsAtMs: numericTimestamp(activity.timestamps?.end),
    trackId: activity.syncId?.trim() ? activity.syncId.trim() : null,
    artworkUrl: resolveArtworkUrl(activity.assets?.largeImage),
  };
}

function numericTimestamp(value: number | null | undefined): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return null;
  }
  return num;
}
