import { ComponentType, ThumbnailSize } from "discord-api-types/v10";
import { describe, expect, it } from "vitest";

import type { SpotifyTrack } from "../../src/features/spotify/activity.js";
import { formatNowPlayingCard, formatStoppedEmbed } from "../../src/features/spotify/formatter.js";
import { collectComponentText } from "../lib/component-text.js";

const baseTrack: SpotifyTrack = {
  title: "Never Gonna Give You Up",
  artist: "Rick Astley",
  album: "Whenever You Need Somebody",
  startedAtMs: 1_700_000_000_000,
  endsAtMs: 1_700_000_180_000,
  trackId: "4uLU6hMCjMI75M1A2tKUQC",
  artworkUrl: "https://i.scdn.co/image/abc123",
};

const listener = { userId: "user-1", displayName: "alice" };
const cardToken = "np1-user-1-test-token";

function cardComponents(track: SpotifyTrack) {
  const payload = formatNowPlayingCard(track, listener, cardToken);
  if (!("components" in payload)) {
    throw new Error("expected a V2 card payload");
  }
  return payload.components;
}

function cardText(track: SpotifyTrack): string {
  return collectComponentText(cardComponents(track)).join("\n");
}

describe("formatNowPlayingCard", () => {
  it("returns a V2 payload with the listener heading and linked track", () => {
    const payload = formatNowPlayingCard(baseTrack, listener, cardToken);
    expect(payload).toMatchObject({ flags: 32768, embeds: [] });
    const text = cardText(baseTrack);
    expect(text).toContain("alice");
    expect(text).toContain("は今これを聴いています");
    expect(text).toContain("Never Gonna Give You Up");
    expect(text).toContain("Rick Astley");
    expect(text).toContain("Whenever You Need Somebody");
    expect(text).toContain("https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC");
  });

  it("renders album art as a Medium Responsive section thumbnail", () => {
    const components = cardComponents(baseTrack);
    const section = components.find((c) => c.type === ComponentType.Section) as
      | { accessory?: { type: number; size?: number; media?: { url?: string } } }
      | undefined;
    expect(section).toBeDefined();
    expect(section?.accessory?.type).toBe(ComponentType.Thumbnail);
    expect(section?.accessory?.size).toBe(ThumbnailSize.MediumResponsive);
    expect(section?.accessory?.media?.url).toBe("https://i.scdn.co/image/abc123");
  });

  it("renders an image-less card when artwork is unavailable", () => {
    const components = cardComponents({ ...baseTrack, artworkUrl: null });
    expect(components.some((c) => c.type === ComponentType.Section)).toBe(false);
    expect(components.every((c) => c.type === ComponentType.TextDisplay)).toBe(true);
    expect(cardText({ ...baseTrack, artworkUrl: null })).toContain("Never Gonna Give You Up");
  });

  it("omits the Spotify link for missing or invalid track ids", () => {
    for (const trackId of [null, "track-1", "4uLU6hMCjMI75M1A2tKUQC-extra"]) {
      const text = cardText({ ...baseTrack, trackId });
      expect(text).not.toContain("open.spotify.com");
      expect(text).toContain("**Never Gonna Give You Up**");
    }
  });

  it("embeds the card correlation token as a dedicated subtext component at a fixed index", () => {
    const components = cardComponents(baseTrack);
    const tokenComponent = components[1] as { type: number; content?: string } | undefined;
    expect(tokenComponent?.type).toBe(ComponentType.TextDisplay);
    expect(tokenComponent?.content).toBe(`-# ${cardToken}`);
    const text = cardText(baseTrack);
    expect(text).toContain(`-# ${cardToken}`);
  });

  it("omits the album line when album is null", () => {
    const text = cardText({ ...baseTrack, album: null });
    expect(text).not.toContain("Whenever You Need Somebody");
  });
});

describe("formatStoppedEmbed", () => {
  it("formats a stopped embed for the ended reason", () => {
    const embed = formatStoppedEmbed(listener, "ended");
    expect(embed.title).toBe("alice は再生を停止しました");
    expect(embed.description).toContain("再生停止");
  });

  it("formats a stopped embed for the stale reason", () => {
    const embed = formatStoppedEmbed(listener, "stale");
    expect(embed.description).toContain("最終更新");
  });

  it("formats a stopped embed for the left reason", () => {
    const embed = formatStoppedEmbed(listener, "left");
    expect(embed.description).toContain("サーバ退出");
  });
});
