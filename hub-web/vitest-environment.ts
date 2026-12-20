// 集成测试在 Node 中运行，但需要 SFC 按客户端模式编译（render 而非 ssrRender）。
export default {
  name: 'client-node',
  transformMode: 'web' as const,
  setup() {
    return { teardown() {} };
  },
};
