import { IconButton } from "@excalidraw/excalidraw/components/IconButton";
import { createIcon } from "@excalidraw/excalidraw/components/icons";

// VS Code ribbon logo, on the 24x24 icon grid used by the toolbar icons
const vsCodeIcon = createIcon(
  <path
    fill="currentColor"
    d="M23.15 2.587L18.21.21a1.494 1.494 0 0 0-1.705.29l-9.46 8.63-4.12-3.128a1.001 1.001 0 0 0-1.276.057L.327 7.261A1 1 0 0 0 .326 8.74L3.899 12 .326 15.26a1 1 0 0 0 .001 1.479L1.578 18.02a1.001 1.001 0 0 0 1.276.057l4.12-3.128 9.46 8.63a1.492 1.492 0 0 0 1.705.29l4.94-2.377A1.5 1.5 0 0 0 24 20.06V3.939a1.5 1.5 0 0 0-.85-1.352zm-5.146 14.861L10.826 12l7.178-5.448v10.896z"
  />,
  { width: 24, height: 24 },
);

const LABEL = "打开 VS Code 沙箱";

/**
 * Toolbar button that toggles the in-canvas VS Code sandbox panel —
 * VsCodePanel fetches /api/sandbox and embeds the preview in an iframe.
 */
export const VsCodeToolbarButton = ({
  isOpen,
  onToggle,
}: {
  isOpen: boolean;
  onToggle: () => void;
}) => (
  <>
    <div className="App-toolbar__divider" style={{ marginLeft: "0.25rem" }} />
    <IconButton
      type="toggle"
      checked={isOpen}
      icon={vsCodeIcon}
      title={LABEL}
      aria-label={LABEL}
      data-testid="toolbar-vscode-sandbox"
      onSelect={onToggle}
    />
  </>
);
