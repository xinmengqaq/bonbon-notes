import { Button, Icon } from "../../ui-kit/index.ts";
import "./shell.css";

export interface MainEmptyProps {
  /** 没有打开任何一篇时的「写一页」；不传时只留一片叶子。 */
  onCreate?: () => void;
}

/** 主区的中性空态：原型的 pane-empty，叶子加一个写一页入口。 */
export function MainEmpty({ onCreate }: MainEmptyProps) {
  return (
    <div className="pane-empty">
      <Icon name="leaf" size={26} />
      {onCreate === undefined ? null : (
        <Button variant="primary" onClick={onCreate}>
          写一页
        </Button>
      )}
    </div>
  );
}
