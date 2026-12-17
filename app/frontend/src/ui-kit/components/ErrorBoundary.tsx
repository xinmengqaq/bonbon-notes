import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button } from "./Button.tsx";
import { EmptyState } from "./EmptyState.tsx";
import "./error-boundary.css";

interface Props {
  children: ReactNode;
}

interface State {
  failed: boolean;
}

/**
 * 兜住渲染错误。没有它，任何未捕获的渲染错误都会让 React 卸掉整棵树，窗口一片白。
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // 日志通道在后端，这条路已经断了；先留在控制台。
    console.error("The interface crashed", error, info.componentStack);
  }

  render(): ReactNode {
    if (!this.state.failed) {
      return this.props.children;
    }
    return (
      <main className="crash">
        <EmptyState
          icon="warning"
          title="界面出了点问题。"
          action={<Button onClick={() => location.reload()}>重新开始</Button>}
        />
      </main>
    );
  }
}
