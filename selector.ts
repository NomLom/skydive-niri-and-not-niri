/** Selection is pure so environment matrices can be tested without any device access. */
export const choices = {
  capture: ["pipewire", "ext-image-copy", "wlr-screencopy", "x11", "drm"],
  input: ["multi-seat", "libei", "notify", "xtest", "uinput"],
  activity: ["evdev", "cursor", "none"],
  overlay: ["wayland", "gnome", "x11"],
} as const;
export type Role = keyof typeof choices;
export type Selection = { [K in Role]: (typeof choices)[K][number] };
export type Options = Partial<Selection>;
export type Capabilities = { [K in Role]: readonly string[] };
export const roles = Object.keys(choices) as Role[];
export class BackendError extends Error {}

export function parseBackends(argv: string[]) {
  const options: Options = {};
  const rest: string[] = [];
  let legacy = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") { rest.push(...argv.slice(i)); break; }
    if (arg === "--legacy-niri") { legacy = true; continue; }
    const role = roles.find(k => arg === "--" + k || arg.startsWith("--" + k + "="));
    if (!role) { rest.push(arg); continue; }
    const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : argv[++i];
    if (role in options || !value || !(choices[role] as readonly string[]).includes(value))
      throw new BackendError("Specify --" + role + " once with one of " + choices[role].join(", "));
    Object.assign(options, { [role]: value });
  }
  if (legacy && Object.keys(options).length) throw new BackendError("--legacy-niri cannot override individual backends");
  return { options, rest, legacy };
}

export function selectBackends(caps: Capabilities, options: Options): Selection {
  for (const role of roles) {
    const required = options[role];
    if (required && !caps[role].includes(required))
      throw new BackendError("--" + role + " " + required + " unavailable (unsupported, missing dependency or access)");
  }
  function list<K extends Role>(role: K) {
    const entries = choices[role].filter(v => caps[role].includes(v) && (!options[role] || options[role] === v));
    if (!entries.length) throw new BackendError("No available " + role + " backend");
    return entries as Selection[K][];
  }
  const inputs = list("input"), monitors = list("activity"), captures = list("capture");
  const overlay = list("overlay")[0]!;
  let selected: Selection | undefined, best = -1;
  for (const capture of captures) for (const input of inputs) for (const activity of monitors) {
    const portal = input === "libei" || input === "notify";
    if ((portal || activity === "cursor") && capture !== "pipewire") continue;
    if (input === "xtest" && capture !== "x11" && capture !== "drm") continue;
    if (input === "multi-seat" && (activity !== "none" || capture === "x11")) continue;
    const level = input === "multi-seat" ? 3 : activity === "evdev" ? 2 : activity === "cursor" ? 1 : 0;
    // A usable conventional capture always wins over a direct display read.
    const score = level + (capture === "drm" ? 0 : 4);
    if (score > best) { best = score; selected = { capture, input, activity, overlay }; }
  }
  if (!selected) throw new BackendError("Incompatible or unavailable backends " + JSON.stringify(options));
  return selected;
}
