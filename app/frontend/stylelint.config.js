// 样式的底线只有一条：颜色零裸写。取值只进 ui-kit/tokens.css 与 themes/ 下的覆盖文件，
// 其余地方一律 var(--…)（见 docs/项目结构.md §12.1）。
export default {
  ignoreFiles: ["src/ui-kit/tokens.css", "src/ui-kit/themes/blossom.css"],
  rules: {
    // 键是属性的正则（/./ = 任何属性），值是不许在属性值里出现的写法：
    // #hex、rgb(…)、rgba(…)、hsl(…)、hsla(…)。
    "declaration-property-value-disallowed-list": {
      "/./": /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/,
    },
  },
};
