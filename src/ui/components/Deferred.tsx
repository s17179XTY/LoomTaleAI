import { Component, Suspense, type ReactNode } from 'react';

/** 网络不通或旧页面的分块已被新版替换时，保留导航和输入框，不能自动重载丢掉编辑。 */
export default class Deferred extends Component<{ children: ReactNode; onCancel: () => void }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (this.state.failed) return (
      <div role="alert" className="p-4 text-[13px]">
        无法打开此功能，请检查网络或稍后刷新。
        <button type="button" className="dsh-chip ml-2" onClick={this.props.onCancel}>返回</button>
      </div>
    );
    return <Suspense fallback={<div role="status" className="p-3 text-[13px] text-slate-500">正在加载…</div>}>
      {this.props.children}
    </Suspense>;
  }
}
