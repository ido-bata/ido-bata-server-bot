import { ActivityType } from "discord.js";
import { describe, expect, it } from "vitest";

import {
  isSpotifyActivity,
  parseSpotifyActivity,
  resolveArtworkUrl,
  type SpotifyActivityShape,
} from "../../src/features/spotify/activity.js";

describe("spotify activity", () => {
  const spotifyActivity: SpotifyActivityShape = {
    type: ActivityType.Listening,
    name: "Spotify",
    applicationId: null,
    details: "Never Gonna Give You Up",
    state: "Rick Astley",
    syncId: "4uLU6hMCjMI75M1A2tKUQC",
    assets: {
      largeText: "Whenever You Need Somebody",
      largeImage: "spotify:abc123DEF456",
      smallText: null,
      smallImage: null,
    },
    timestamps: {
      start: 1_700_000_000_000,
      end: 1_700_000_180_000,
    },
  };

  it("detects a Spotify activity by name", () => {
    expect(isSpotifyActivity(spotifyActivity)).toBe(true);
  });

  it("detects a Spotify activity by applicationId", () => {
    expect(isSpotifyActivity({ ...spotifyActivity, name: null, applicationId: "spotify" })).toBe(
      true,
    );
  });

  it("rejects non-Spotify listening activity", () => {
    expect(
      isSpotifyActivity({
        type: ActivityType.Listening,
        name: "Apple Music",
        applicationId: null,
      }),
    ).toBe(false);
  });

  it("rejects activities of a different type", () => {
    expect(
      isSpotifyActivity({
        type: ActivityType.Playing,
        name: "Spotify",
        applicationId: null,
      }),
    ).toBe(false);
  });

  it("rejects null or undefined", () => {
    expect(isSpotifyActivity(null)).toBe(false);
    expect(isSpotifyActivity(undefined)).toBe(false);
  });

  it("parses a Spotify activity into a track", () => {
    const track = parseSpotifyActivity([spotifyActivity]);
    expect(track).toEqual({
      title: "Never Gonna Give You Up",
      artist: "Rick Astley",
      album: "Whenever You Need Somebody",
      startedAtMs: 1_700_000_000_000,
      endsAtMs: 1_700_000_180_000,
      trackId: "4uLU6hMCjMI75M1A2tKUQC",
      artworkUrl: "https://i.scdn.co/image/abc123DEF456",
    });
  });

  it("returns null when no activity in the list is Spotify", () => {
    const track = parseSpotifyActivity([
      { type: ActivityType.Playing, name: "Minecraft" },
      { type: ActivityType.Watching, name: "YouTube" },
    ]);
    expect(track).toBeNull();
  });

  it("returns null when the Spotify activity is missing required fields", () => {
    expect(parseSpotifyActivity([{ ...spotifyActivity, details: null }])).toBeNull();
    expect(parseSpotifyActivity([{ ...spotifyActivity, state: null }])).toBeNull();
  });

  it("treats null or undefined activity lists as no Spotify playback", () => {
    expect(parseSpotifyActivity(null)).toBeNull();
    expect(parseSpotifyActivity(undefined)).toBeNull();
  });

  it("ignores non-Spotify entries before finding a Spotify entry", () => {
    const track = parseSpotifyActivity([
      { type: ActivityType.Playing, name: "Visual Studio Code" },
      spotifyActivity,
    ]);
    expect(track?.title).toBe("Never Gonna Give You Up");
  });
});

describe("resolveArtworkUrl", () => {
  it("maps spotify: asset ids to the Spotify CDN", () => {
    expect(resolveArtworkUrl("spotify:abc123DEF456")).toBe("https://i.scdn.co/image/abc123DEF456");
  });

  it("maps mp:external assets to the Discord media proxy", () => {
    expect(resolveArtworkUrl("mp:external/abc123/art.png")).toBe(
      "https://media.discordapp.net/external/abc123/art.png",
    );
  });

  it("accepts direct https URLs on trusted CDN hosts", () => {
    expect(resolveArtworkUrl("https://i.scdn.co/image/xyz")).toBe("https://i.scdn.co/image/xyz");
    expect(resolveArtworkUrl("https://media.discordapp.net/external/a/b.png")).toBe(
      "https://media.discordapp.net/external/a/b.png",
    );
  });

  it("rejects untrusted, malformed, and non-URL assets", () => {
    expect(resolveArtworkUrl(null)).toBeNull();
    expect(resolveArtworkUrl("")).toBeNull();
    expect(resolveArtworkUrl("spotify:")).toBeNull();
    expect(resolveArtworkUrl("spotify:bad id!")).toBeNull();
    expect(resolveArtworkUrl("mp:internal/abc")).toBeNull();
    expect(resolveArtworkUrl("mp:external/")).toBeNull();
    expect(resolveArtworkUrl("http://i.scdn.co/image/x")).toBeNull();
    expect(resolveArtworkUrl("https://evil.example.com/x.png")).toBeNull();
    expect(resolveArtworkUrl("12345678901234567890123456789012")).toBeNull();
    expect(resolveArtworkUrl("not a url")).toBeNull();
  });
});
