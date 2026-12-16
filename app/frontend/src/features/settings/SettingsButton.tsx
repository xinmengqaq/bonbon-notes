import { Icon, IconButton } from "../../ui-kit/index.ts";
import "./settings.css";

export const SETTINGS_TRIGGER_ID = "settings-trigger";

export interface SettingsButtonProps {
  onClick: () => void;
}

/** 左侧图标栏底部的设置入口。 */
export function SettingsButton({ onClick }: SettingsButtonProps) {
  return (
    <IconButton
      id={SETTINGS_TRIGGER_ID}
      className="settings-trigger"
      label="设置"
      onClick={onClick}
    >
      <Icon name="settings" size={17} />
    </IconButton>
  );
}
