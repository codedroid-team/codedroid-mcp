/**
 * What the Claude plugin directory's copy of the skills holds (claude-plugin/skills/).
 *
 * The directory plugin reaches the phone through CodeDroid's hosted server scoped to testing the
 * user's own app: the phone tools without run_task, clipboard or notifications, acting only in the
 * app under test. Its skills are skills/ with every passage between `<!-- directory:omit -->` and
 * `<!-- /directory:omit -->` cut (the local bridge, CodeDroid tasks, recorded flows), and a
 * description of their own where the shared one names what the directory plugin cannot do.
 */

export const DIRECTORY_SKILLS = ["codedroid-phone", "test-on-device"];

/** The hosted server's tools at /mcp/test: what the directory skills may name. */
export const DIRECTORY_TOOLS = new Set([
  "codedroid_devices",
  "get_screen",
  "take_screenshot",
  "tap",
  "long_press",
  "swipe",
  "type_text",
  "press_key",
  "open_app",
  "list_apps",
  "wait_for",
  "open_url",
  "dismiss_keyboard",
  "alert",
  "scroll_until",
  "device_info",
  "claim_device",
  "release_device",
]);

const DESCRIPTIONS = {
  "codedroid-phone":
    "Drive the user's Android phone through CodeDroid's MCP tools (get_screen, tap, type_text, swipe, open_app, wait_for) to see and test the Android app they are building on a real device. Use whenever a task means seeing or doing something in that app on the phone - checking a screen, tapping through it, typing into a field, or reading what it shows.",
  "test-on-device":
    "Verify an Android app change on the user's real Android phone - build, install, open, drive the changed screens with CodeDroid, check logcat for crashes, run instrumentation tests, and report what was seen. Use after changing Android app code, when asked to test, reproduce or verify something on a device, or before saying an Android change works.",
};

const BLOCK = /^<!-- directory:omit -->\n[\s\S]*?^<!-- \/directory:omit -->\n/gm;
const INLINE = /<!-- directory:omit -->[\s\S]*?<!-- \/directory:omit -->/g;

/** The directory plugin's SKILL.md for `name`, from skills/<name>/SKILL.md's text. */
export function directorySkill(name, text) {
  const out = text.replace(BLOCK, "").replace(INLINE, "").replace(/\n{3,}/g, "\n\n");
  if (out.includes("directory:omit")) throw new Error(`skills/${name}/SKILL.md: a directory:omit marker without its pair`);
  const description = DESCRIPTIONS[name];
  return description ? out.replace(/^description: .*$/m, `description: ${description}`) : out;
}
