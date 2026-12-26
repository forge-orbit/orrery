import { defineTheme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";

// Scope the shared height to controls so badges keep their compact scale.
const controlSizes = {
  "--size-element-sm": "var(--orrery-control-size)",
  "--size-element-md": "var(--orrery-control-size)",
  "--size-element-lg": "var(--orrery-control-size)",
};

const fieldControlBase = {
  ...controlSizes,
  borderRadius: "var(--orrery-radius)",
  backgroundColor: "var(--orrery-canvas)",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "var(--orrery-control-border)",
  color: "var(--orrery-text)",
  ":hover": {
    borderColor: "var(--orrery-text)",
    boxShadow: "none",
  },
  ":focus-within": {
    borderColor: "var(--orrery-accent)",
    boxShadow:
      "0 0 0 1px var(--orrery-accent), 0 0 0 4px color-mix(in srgb, var(--orrery-accent) 14%, transparent)",
  },
};

const selectorInputBase = {
  ...fieldControlBase,
  ":focus-visible": {
    outline: "none",
    borderColor: "var(--orrery-accent)",
    boxShadow:
      "0 0 0 1px var(--orrery-accent), 0 0 0 4px color-mix(in srgb, var(--orrery-accent) 14%, transparent)",
  },
};

const fieldControlStatus = (borderToken: string, focusShadowColor: string) => ({
  borderColor: borderToken,
  ":hover": {
    borderColor: borderToken,
    boxShadow: `0 0 0 2px color-mix(in srgb, ${focusShadowColor} 18%, transparent)`,
  },
  ":focus-within": {
    borderColor: borderToken,
    boxShadow: `0 0 0 1px ${borderToken}, 0 0 0 4px color-mix(in srgb, ${focusShadowColor} 18%, transparent)`,
  },
});

const selectorStatus = (borderToken: string, focusShadowColor: string) => ({
  ...fieldControlStatus(borderToken, focusShadowColor),
  ":focus-visible": {
    outline: "none",
    borderColor: borderToken,
    boxShadow: `0 0 0 1px ${borderToken}, 0 0 0 4px color-mix(in srgb, ${focusShadowColor} 18%, transparent)`,
  },
});

const fieldControlDisabled = {
  backgroundColor: "var(--orrery-recessed)",
  borderColor: "var(--orrery-border)",
  boxShadow: "none",
  opacity: "0.65",
};

const fieldControlReadonly = {
  backgroundColor: "var(--orrery-recessed)",
  borderColor: "var(--orrery-control-border)",
  boxShadow: "none",
};

const popupSurface = {
  borderRadius: "var(--orrery-panel-radius)",
  backgroundColor: "var(--orrery-surface)",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "var(--orrery-border)",
  boxShadow: "var(--orrery-shadow-sheet)",
};

const optionRowBase = {
  borderRadius: "var(--radius-inner)",
};

const optionRowSelected = {
  backgroundColor: "color-mix(in srgb, var(--orrery-text) 7%, transparent)",
  color: "var(--orrery-text)",
  fontWeight: "500",
};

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
    "--orrery-surface": ["#ffffff", "#19191c"],
    "--orrery-recessed": ["#f4f4f5", "#212125"],
    "--orrery-sidebar": ["#f1f0ec", "#09090a"],
    "--orrery-muted": ["#60606b", "#aeafb9"],
    "--orrery-border": ["#e6e6e2", "#303036"],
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
      "0 3px 10px -3px light-dark(rgb(16 24 40 / 6%), rgb(0 0 0 / 22%)), 0 1px 2px light-dark(rgb(16 24 40 / 4%), rgb(0 0 0 / 16%))",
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
    "--color-overlay": "light-dark(rgb(17 17 19 / 36%), rgb(0 0 0 / 64%))",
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
    "--shadow-inset-success":
      "inset 0px 0px 0px 2px color-mix(in srgb, var(--orrery-success) 24%, transparent)",
    "--shadow-inset-warning":
      "inset 0px 0px 0px 2px color-mix(in srgb, var(--orrery-attention-line) 24%, transparent)",
    "--shadow-inset-error":
      "inset 0px 0px 0px 2px color-mix(in srgb, var(--orrery-error) 24%, transparent)",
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
        paddingBlock: "var(--spacing-5)",
      },
      "mode:topbar": {
        backgroundColor: "transparent",
        paddingBlock: "var(--spacing-2)",
        paddingInline: "var(--spacing-3)",
        minBlockSize: "3.25rem",
        flex: "1 1 auto",
        minInlineSize: "0",
      },
    },
    "side-nav-item": {
      base: {
        borderRadius: "var(--orrery-radius)",
        borderWidth: "1px",
        borderStyle: "solid",
        borderColor: "transparent",
        paddingInline: "calc(var(--spacing-2) - 1px)",
        color: "var(--orrery-text)",
        ":hover": {
          backgroundColor: "color-mix(in srgb, var(--orrery-text) 5%, transparent)",
        },
      },
      selected: {
        backgroundColor: "var(--orrery-surface)",
        borderColor: "var(--orrery-border)",
        color: "var(--orrery-text)",
        fontWeight: "600",
        boxShadow: "var(--orrery-shadow-card)",
        ":hover": {
          backgroundColor: "var(--orrery-surface)",
        },
      },
    },
    token: {
      base: {
        borderRadius: "var(--radius-full)",
        borderWidth: "1px",
        borderStyle: "solid",
        borderColor: "color-mix(in srgb, currentColor 18%, transparent)",
      },
    },
    "tab-list": {
      base: {
        borderColor: "var(--orrery-border)",
      },
    },
    tab: {
      base: {
        borderRadius: "var(--orrery-radius)",
        color: "var(--orrery-muted)",
        ":hover": {
          color: "var(--orrery-text)",
          backgroundColor: "color-mix(in srgb, var(--orrery-text) 4%, transparent)",
        },
      },
      selected: {
        color: "var(--orrery-text)",
        fontWeight: "600",
      },
    },
    "tab-indicator": {
      selected: {
        backgroundColor: "var(--orrery-accent)",
      },
    },
    breadcrumbs: {
      base: {
        color: "var(--orrery-muted)",
      },
    },
    "breadcrumb-item": {
      base: {
        borderRadius: "var(--radius-inner)",
        color: "var(--orrery-muted)",
        ":hover": {
          color: "var(--orrery-text)",
        },
      },
    },
    "breadcrumb-item-menu-trigger": {
      base: {
        borderRadius: "var(--radius-inner)",
        color: "var(--orrery-muted)",
        ":hover": {
          backgroundColor: "var(--orrery-recessed)",
          color: "var(--orrery-text)",
        },
      },
    },
    "breadcrumb-menu": {
      base: popupSurface,
    },
    "dropdown-menu": {
      base: popupSurface,
      "presentation:bottom-sheet": {
        borderWidth: "0",
        borderRadius: "0",
        backgroundColor: "transparent",
        boxShadow: "none",
      },
    },
    "dropdown-menu-item": {
      base: {
        ...optionRowBase,
        color: "var(--orrery-text)",
      },
      "variant:destructive": {
        color: "var(--orrery-error)",
      },
    },
    "dropdown-menu-section-heading": {
      base: {
        color: "var(--orrery-muted)",
      },
    },
    "dropdown-menu-divider": {
      base: {
        backgroundColor: "var(--orrery-border)",
        borderColor: "var(--orrery-border)",
      },
    },
    popover: {
      base: popupSurface,
    },
    dialog: {
      base: {
        borderRadius: "var(--radius-page)",
        backgroundColor: "var(--orrery-surface)",
        borderWidth: "1px",
        borderStyle: "solid",
        borderColor: "var(--orrery-border)",
        boxShadow: "var(--orrery-shadow-overlay)",
      },
      "variant:fullscreen": {
        borderRadius: "0",
        borderWidth: "0",
        boxShadow: "none",
      },
    },
    "dialog-header": {
      base: {
        color: "var(--orrery-text)",
      },
    },
    "alert-dialog": {
      base: {
        borderRadius: "var(--radius-page)",
        backgroundColor: "var(--orrery-surface)",
        borderWidth: "1px",
        borderStyle: "solid",
        borderColor: "var(--orrery-border)",
        boxShadow: "var(--orrery-shadow-overlay)",
      },
    },
    drawer: {
      base: {
        backgroundColor: "var(--orrery-surface)",
        borderColor: "var(--orrery-border)",
        boxShadow: "var(--orrery-shadow-overlay)",
      },
      "side:end": {
        borderInlineStart: "1px solid var(--orrery-border)",
        borderStartStartRadius: "var(--orrery-panel-radius)",
        borderEndStartRadius: "var(--orrery-panel-radius)",
      },
      "side:start": {
        borderInlineEnd: "1px solid var(--orrery-border)",
        borderStartEndRadius: "var(--orrery-panel-radius)",
        borderEndEndRadius: "var(--orrery-panel-radius)",
      },
    },
    "drawer-header": {
      base: {
        color: "var(--orrery-text)",
      },
    },
    table: {
      base: {
        inlineSize: "100%",
        minInlineSize: "46rem",
        tableLayout: "auto",
      },
    },
    "table-scroll-wrapper": {
      base: {
        inlineSize: "100%",
        maxInlineSize: "100%",
        overflowX: "auto",
        WebkitOverflowScrolling: "touch",
        scrollbarWidth: "thin",
      },
    },
    "table-header-cell": {
      base: {
        color: "var(--orrery-muted)",
        fontWeight: "600",
        whiteSpace: "nowrap",
      },
    },
    "table-cell": {
      base: {
        verticalAlign: "middle",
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
        borderInlineEnd: "1px solid var(--orrery-border)",
      },
    },
    "app-shell-header": {
      base: {
        backgroundColor: "var(--orrery-sidebar)",
        borderBlockEnd: "1px solid var(--orrery-border)",
      },
    },
    field: {
      base: {
        borderRadius: "var(--orrery-radius)",
      },
    },
    "empty-state-description": {
      base: {
        color: "var(--orrery-muted)",
        maxInlineSize: "42ch",
        textWrap: "pretty",
      },
    },
    "field-label": {
      base: {
        color: "var(--orrery-text)",
        fontWeight: "600",
      },
    },
    "field-status": {
      base: {
        borderRadius: "var(--orrery-radius)",
      },
      "type:error": {
        backgroundColor: "var(--orrery-error-fill)",
        color: "var(--orrery-error)",
      },
      "type:warning": {
        backgroundColor: "var(--orrery-attention-fill)",
        color: "var(--orrery-attention-text)",
      },
      "type:success": {
        backgroundColor: "var(--orrery-success-fill)",
        color: "var(--orrery-success)",
      },
    },
    "power-search": {
      base: controlSizes,
    },
    "text-input": {
      base: fieldControlBase,
      "status:error": fieldControlStatus("var(--orrery-error)", "var(--orrery-error)"),
      "status:warning": fieldControlStatus(
        "var(--orrery-attention-line)",
        "var(--orrery-attention-line)",
      ),
      "status:success": fieldControlStatus("var(--orrery-success)", "var(--orrery-success)"),
      disabled: fieldControlDisabled,
      readonly: fieldControlReadonly,
    },
    "text-area": {
      base: fieldControlBase,
      "status:error": fieldControlStatus("var(--orrery-error)", "var(--orrery-error)"),
      "status:warning": fieldControlStatus(
        "var(--orrery-attention-line)",
        "var(--orrery-attention-line)",
      ),
      "status:success": fieldControlStatus("var(--orrery-success)", "var(--orrery-success)"),
      disabled: fieldControlDisabled,
      readonly: fieldControlReadonly,
    },
    "text-area-control": {
      base: {
        color: "var(--orrery-text)",
      },
    },
    "text-area-counter": {
      base: {
        color: "var(--orrery-muted)",
      },
    },
    "number-input": {
      base: fieldControlBase,
      "status:error": fieldControlStatus("var(--orrery-error)", "var(--orrery-error)"),
      "status:warning": fieldControlStatus(
        "var(--orrery-attention-line)",
        "var(--orrery-attention-line)",
      ),
      "status:success": fieldControlStatus("var(--orrery-success)", "var(--orrery-success)"),
      disabled: fieldControlDisabled,
      readonly: fieldControlReadonly,
    },
    selector: {
      base: {
        ...controlSizes,
        borderRadius: "var(--orrery-radius)",
      },
      "variant:input": selectorInputBase,
      "variant:input+status:error": selectorStatus("var(--orrery-error)", "var(--orrery-error)"),
      "variant:input+status:warning": selectorStatus(
        "var(--orrery-attention-line)",
        "var(--orrery-attention-line)",
      ),
      "variant:input+status:success": selectorStatus(
        "var(--orrery-success)",
        "var(--orrery-success)",
      ),
      "variant:secondary": {
        backgroundColor: "var(--orrery-canvas)",
        borderWidth: "1px",
        borderStyle: "solid",
        borderColor: "var(--orrery-control-border)",
        color: "var(--orrery-text)",
        ":hover": {
          backgroundColor: "var(--orrery-recessed)",
          borderColor: "var(--orrery-text)",
        },
      },
      "variant:ghost": {
        color: "var(--orrery-text)",
        ":hover": {
          backgroundColor: "var(--orrery-recessed)",
        },
      },
      disabled: fieldControlDisabled,
      readonly: fieldControlReadonly,
    },
    "selector-popup": {
      base: popupSurface,
    },
    "selector-option-row": {
      base: optionRowBase,
      selected: optionRowSelected,
    },
    "multi-selector": {
      base: {
        ...controlSizes,
        borderRadius: "var(--orrery-radius)",
      },
      "variant:input": selectorInputBase,
      "variant:input+status:error": selectorStatus("var(--orrery-error)", "var(--orrery-error)"),
      "variant:input+status:warning": selectorStatus(
        "var(--orrery-attention-line)",
        "var(--orrery-attention-line)",
      ),
      "variant:input+status:success": selectorStatus(
        "var(--orrery-success)",
        "var(--orrery-success)",
      ),
      "variant:secondary": {
        backgroundColor: "var(--orrery-canvas)",
        borderWidth: "1px",
        borderStyle: "solid",
        borderColor: "var(--orrery-control-border)",
        color: "var(--orrery-text)",
        ":hover": {
          backgroundColor: "var(--orrery-recessed)",
          borderColor: "var(--orrery-text)",
        },
      },
      "variant:ghost": {
        color: "var(--orrery-text)",
        ":hover": {
          backgroundColor: "var(--orrery-recessed)",
        },
      },
      disabled: fieldControlDisabled,
      readonly: fieldControlReadonly,
    },
    "multi-selector-popup": {
      base: popupSurface,
    },
    "multi-selector-option": {
      base: optionRowBase,
      selected: optionRowSelected,
    },
    "checkbox-indicator": {
      base: {
        borderWidth: "1px",
        borderStyle: "solid",
        borderColor: "var(--orrery-control-border)",
        borderRadius: "var(--radius-inner)",
        backgroundColor: "var(--orrery-canvas)",
      },
      checked: {
        backgroundColor: "var(--orrery-accent)",
        borderColor: "var(--orrery-accent)",
        color: "var(--orrery-on-accent)",
      },
      "checked:indeterminate": {
        backgroundColor: "var(--orrery-accent)",
        borderColor: "var(--orrery-accent)",
        color: "var(--orrery-on-accent)",
      },
      disabled: {
        backgroundColor: "var(--orrery-recessed)",
        borderColor: "var(--orrery-border)",
      },
    },
    "checkbox-label": {
      base: {
        color: "var(--orrery-text)",
        fontWeight: "500",
      },
    },
    switch: {
      base: {
        borderWidth: "1px",
        borderStyle: "solid",
        borderColor: "var(--orrery-control-border)",
        backgroundColor: "var(--orrery-recessed)",
      },
      checked: {
        backgroundColor: "var(--orrery-accent)",
        borderColor: "var(--orrery-accent)",
      },
      disabled: {
        opacity: "0.6",
      },
    },
    "switch-thumb": {
      base: {
        backgroundColor: "var(--orrery-canvas)",
      },
      checked: {
        backgroundColor: "var(--orrery-on-accent)",
      },
    },
    "switch-label": {
      base: {
        color: "var(--orrery-text)",
        fontWeight: "500",
      },
    },
    "file-input": {
      base: {
        borderRadius: "var(--orrery-radius)",
        borderColor: "var(--orrery-control-border)",
        backgroundColor: "var(--orrery-recessed)",
      },
      "mode:dropzone": {
        borderRadius: "var(--orrery-panel-radius)",
        borderWidth: "1px",
        borderStyle: "dashed",
        borderColor: "var(--orrery-control-border)",
        backgroundColor: "var(--orrery-recessed)",
        ":hover": {
          borderColor: "var(--orrery-text)",
        },
      },
      "status:error": {
        borderColor: "var(--orrery-error)",
        backgroundColor: "var(--orrery-error-fill)",
      },
    },
    button: {
      base: {
        ...controlSizes,
        borderRadius: "var(--orrery-radius)",
        "--button-focus-offset": "2px",
      },
      "variant:primary": {
        backgroundColor: "var(--orrery-accent)",
        color: "var(--orrery-on-accent)",
        ":hover": {
          backgroundColor: "var(--orrery-accent-hover)",
        },
      },
      "variant:secondary": {
        backgroundColor: "var(--orrery-canvas)",
        color: "var(--orrery-text)",
        borderWidth: "1px",
        borderStyle: "solid",
        borderColor: "var(--orrery-control-border)",
        ":hover": {
          backgroundColor: "var(--orrery-recessed)",
          borderColor: "var(--orrery-text)",
        },
      },
      "variant:ghost": {
        backgroundColor: "transparent",
        color: "var(--orrery-text)",
        ":hover": {
          backgroundColor: "var(--orrery-recessed)",
        },
      },
      "variant:destructive": {
        backgroundColor: "var(--orrery-error-fill)",
        color: "var(--orrery-error)",
        borderWidth: "1px",
        borderStyle: "solid",
        borderColor: "var(--orrery-error)",
        ":hover": {
          backgroundColor: "color-mix(in srgb, var(--orrery-error) 12%, var(--orrery-error-fill))",
        },
      },
    },
    "toggle-button": {
      base: {
        borderRadius: "var(--orrery-radius)",
        borderWidth: "1px",
        borderStyle: "solid",
        borderColor: "var(--orrery-control-border)",
        backgroundColor: "var(--orrery-canvas)",
        color: "var(--orrery-text)",
        ":hover": {
          backgroundColor: "var(--orrery-recessed)",
          borderColor: "var(--orrery-text)",
        },
      },
      "isPressed:true": {
        backgroundColor: "var(--orrery-accent)",
        borderColor: "var(--orrery-accent)",
        color: "var(--orrery-on-accent)",
        ":hover": {
          backgroundColor: "var(--orrery-accent-hover)",
          borderColor: "var(--orrery-accent-hover)",
          color: "var(--orrery-on-accent)",
        },
      },
    },
    "segmented-control": {
      base: {
        ...controlSizes,
        borderRadius: "var(--orrery-radius)",
        backgroundColor: "var(--orrery-recessed)",
        borderWidth: "1px",
        borderStyle: "solid",
        borderColor: "var(--orrery-border)",
      },
    },
    "segmented-control-item": {
      base: {
        ...controlSizes,
        color: "var(--orrery-muted)",
        fontWeight: "500",
      },
      selected: {
        backgroundColor: "var(--orrery-canvas)",
        color: "var(--orrery-text)",
        fontWeight: "600",
        boxShadow: "var(--orrery-shadow-card)",
      },
    },
  },
});
