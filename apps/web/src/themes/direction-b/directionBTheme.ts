import { defineTheme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";

/*
 * Direction B. Keeps the `--orrery-*` local token names so the app's global stylesheet works
 * with either theme. Values come from `docs/design/direction-b/tokens.css` (plus inferred
 * dark/sheet shadows flagged for designer sign-off).
 */
export const directionBTheme = defineTheme({
  name: "direction-b",
  extends: neutralTheme,
  // Named here as well as in `tokens`: the touch type scale (below 1024px) resets the font
  // families from this setting, which would otherwise bring back the base theme's Figtree.
  typography: {
    body: { family: "Inter Variable", fallbacks: "Inter, system-ui, sans-serif" },
    heading: { family: "Manrope Variable", fallbacks: "Manrope, system-ui, sans-serif" },
    code: { family: "ui-monospace", fallbacks: '"SFMono-Regular", Consolas, monospace' },
  },
  localTokens: {
    "--orrery-ink": "#111113",
    "--orrery-cream": "#f6f3ec",
    "--orrery-orange": "#f2561d",
    "--orrery-canvas": ["#ffffff", "#141416"],
    "--orrery-text": ["#111113", "#f2f2f4"],
    "--orrery-surface": ["#ffffff", "#141416"],
    "--orrery-recessed": ["#f4f4f5", "#1b1b1e"],
    "--orrery-sidebar": ["#f1f0ec", "#09090a"],
    "--orrery-muted": ["#6a6a75", "#9c9ca8"],
    "--orrery-border": ["#ededea", "#242429"],
    "--orrery-control-border": ["#8a8a95", "#6b6b77"],
    "--orrery-accent": ["#111113", "#f2f2f4"],
    "--orrery-accent-hover": ["#2e2e34", "#dcdce1"],
    "--orrery-on-accent": ["#ffffff", "#0b0b0d"],
    "--orrery-agent": ["#0b7a6f", "#3fd0bc"],
    "--orrery-agent-fill": ["#e6f4f1", "#0f2a27"],
    "--orrery-attention-text": ["#8a4a06", "#f7c26b"],
    "--orrery-attention-fill": ["#fef6ea", "#241b0d"],
    "--orrery-attention-line": ["#c2670a", "#f5a524"],
    "--orrery-error": ["#b42318", "#f97066"],
    "--orrery-error-fill": ["#fdecea", "#2b1513"],
    "--orrery-success": ["#067647", "#4ade9b"],
    "--orrery-success-fill": ["#e7f6ee", "#0f2a1b"],
    "--orrery-radius": "10px",
    "--orrery-panel-radius": "16px",
    "--orrery-sans": "'Inter Variable', Inter, system-ui, sans-serif",
    "--orrery-display": "'Manrope Variable', Manrope, system-ui, sans-serif",
    "--orrery-serif": "Georgia, serif",
    "--orrery-mono": 'ui-monospace, "SFMono-Regular", Consolas, monospace',
    // `light-dark()` only accepts `<color>`, never a full shadow list, so each layer pairs its
    // light and dark colors individually (matching Astryx neutralTheme). Dark shadows and sheet
    // elevation are inferred because `tokens.css` defines neither — flagged for designer sign-off.
    "--orrery-shadow-card":
      "0 8px 24px light-dark(rgb(16 24 40 / 7%), rgb(0 0 0 / 38%)), 0 1px 2px light-dark(rgb(16 24 40 / 6%), rgb(0 0 0 / 30%)), inset 0 0 0 1px light-dark(transparent, rgb(255 255 255 / 6%))",
    "--orrery-shadow-sheet":
      "0 2px 4px light-dark(rgb(16 24 40 / 5%), rgb(0 0 0 / 42%)), 0 16px 40px -8px light-dark(rgb(16 24 40 / 12%), rgb(0 0 0 / 55%)), inset 0 0 0 1px light-dark(transparent, rgb(255 255 255 / 9%))",
    "--orrery-shadow-overlay":
      "0 2px 4px light-dark(rgb(16 24 40 / 6%), rgb(0 0 0 / 48%)), 0 32px 80px -12px light-dark(rgb(16 24 40 / 15%), rgb(0 0 0 / 68%)), inset 0 0 0 1px light-dark(transparent, rgb(255 255 255 / 12%))",
  },
  tokens: {
    "--color-background-body": "var(--orrery-canvas)",
    "--color-background-card": "var(--orrery-surface)",
    "--color-background-popover": "var(--orrery-surface)",
    "--color-background-surface": "var(--orrery-surface)",
    "--color-background-muted": "var(--orrery-recessed)",
    "--color-text-primary": "var(--orrery-text)",
    "--color-text-secondary": "var(--orrery-muted)",
    "--color-icon-primary": "var(--orrery-text)",
    "--color-icon-secondary": "var(--orrery-muted)",
    "--color-border": "var(--orrery-border)",
    "--color-border-emphasized": "var(--orrery-control-border)",
    "--color-accent": "var(--orrery-accent)",
    "--color-on-accent": "var(--orrery-on-accent)",
    "--color-text-accent": "var(--orrery-accent)",
    "--color-icon-accent": "var(--orrery-accent)",
    "--color-accent-muted": "var(--orrery-recessed)",
    "--color-error": "var(--orrery-error)",
    "--color-error-muted": "var(--orrery-error-fill)",
    "--color-text-error": "var(--orrery-error)",
    "--color-on-error": "var(--orrery-on-accent)",
    "--color-on-error-muted": "var(--orrery-error)",
    "--color-success": "var(--orrery-success)",
    "--color-success-muted": "var(--orrery-success-fill)",
    "--color-text-success": "var(--orrery-success)",
    "--color-on-success-muted": "var(--orrery-success)",
    "--color-warning-muted": "var(--orrery-attention-fill)",
    "--color-text-warning": "var(--orrery-attention-text)",
    "--color-on-warning-muted": "var(--orrery-attention-text)",
    "--font-family-body": "var(--orrery-sans)",
    "--font-family-heading": "var(--orrery-display)",
    "--font-family-code": "var(--orrery-mono)",
    "--radius-element": "var(--orrery-radius)",
    "--radius-container": "var(--orrery-panel-radius)",
    "--radius-inner": "6px",
    "--radius-page": "24px",
    "--shadow-low": "var(--orrery-shadow-card)",
    "--shadow-med": "var(--orrery-shadow-sheet)",
    "--shadow-high": "var(--orrery-shadow-overlay)",
    "--shadow-inset-hover":
      "inset 0px 0px 0px 2px color-mix(in srgb, var(--orrery-accent) 28%, transparent)",
    "--shadow-inset-selected":
      "inset 0px 0px 0px 2px color-mix(in srgb, var(--orrery-accent) 52%, transparent)",
  },
  components: {
    card: {
      base: {
        borderRadius: "var(--orrery-panel-radius)",
        padding: "var(--spacing-4)",
        borderWidth: "1px",
        borderStyle: "solid",
        borderColor: "var(--color-border)",
        boxShadow: "var(--orrery-shadow-card)",
      },
    },
    "clickable-card": {
      base: {
        borderRadius: "var(--orrery-panel-radius)",
        borderWidth: "1px",
        borderStyle: "solid",
        borderColor: "var(--color-border)",
        boxShadow: "var(--orrery-shadow-card)",
      },
    },
    section: {
      base: {
        padding: "var(--spacing-4)",
      },
      "variant:section": {
        borderRadius: "var(--orrery-panel-radius)",
        borderWidth: "1px",
        borderStyle: "solid",
        borderColor: "var(--color-border)",
        boxShadow: "var(--orrery-shadow-card)",
      },
      "variant:muted": {
        borderRadius: "var(--orrery-panel-radius)",
        borderWidth: "0",
        backgroundColor: "var(--orrery-recessed)",
      },
      "variant:transparent": {
        borderRadius: "0",
      },
    },
    "side-nav": {
      base: {
        backgroundColor: "var(--orrery-sidebar)",
        paddingBlock: "var(--spacing-6)",
      },
    },
    "side-nav-item": {
      base: {
        borderRadius: "var(--orrery-radius)",
      },
      selected: {
        backgroundColor: "color-mix(in srgb, var(--orrery-text) 7%, transparent)",
        color: "var(--orrery-text)",
        fontWeight: "600",
      },
    },
    token: {
      base: {
        borderRadius: "var(--orrery-radius)",
        borderWidth: "1px",
        borderStyle: "solid",
        borderColor: "color-mix(in srgb, currentColor 18%, transparent)",
      },
    },
    tab: {
      base: {
        borderRadius: "var(--orrery-radius)",
      },
      selected: {
        color: "var(--orrery-text)",
        fontWeight: "600",
      },
    },
    table: {
      base: {
        minInlineSize: "0",
      },
    },
    "table-scroll-wrapper": {
      base: {
        maxInlineSize: "100%",
        overflowX: "auto",
      },
    },
    "progress-bar-track": {
      base: {
        backgroundColor: "color-mix(in srgb, var(--orrery-recessed) 50%, var(--orrery-surface))",
      },
    },
    "app-shell-sidenav": {
      base: {
        backgroundColor: "var(--orrery-sidebar)",
        borderInlineEnd: "0",
      },
    },
    "app-shell-header": {
      base: {
        backgroundColor: "var(--orrery-canvas)",
        borderBlockEnd: "1px solid var(--orrery-border)",
      },
    },
  },
});
