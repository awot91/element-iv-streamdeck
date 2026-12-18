// The Modes page: a page for Mode keys that comes with the plugin, as a profile.
//
// A Stream Deck folder would hold Mode keys as well, but the app draws a folder's key itself, so
// it can have none of the Look options. The Modes Page key is the plugin's own: it switches the
// deck to this profile (a plugin can only switch to a profile it brings along), and on the page
// the same action, set to go back, returns to the profile that was showing before.
//
// test/make-profile.mjs writes "profiles/Element IV Modes.streamDeckProfile" from this;
// manifest.json lists it under "Profiles" by its path without the extension, which is also what
// the Modes key asks Stream Deck for.

const NS = "com.awot.element-iv";

/** The plugin's name for the profile: its path in the plugin folder, without .streamDeckProfile. */
export const MODES_PROFILE = "profiles/Element IV Modes";

/** What Stream Deck's list of profiles calls it. */
export const MODES_PROFILE_NAME = "Element IV Modes";

/**
 * Stream Deck + (model 20GBD9901): four keys by two, four dials, "column,row". Back at the top
 * left; the other keys are left free for the user's Mode keys; the Volume dial where it usually is.
 */
export const MODES_PAGE = Object.freeze({
  keys: Object.freeze({
    "0,0": { action: `${NS}.page`, name: "Modes Page", settings: { to: "back", title: "Back" } },
  }),
  dials: Object.freeze({
    "0,0": { action: `${NS}.volume`, name: "Volume", settings: {} },
  }),
});
