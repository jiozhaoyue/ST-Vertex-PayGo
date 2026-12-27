import { defineConfig } from 'vitepress';

export default defineConfig({
  base: '/ST-Vertex-PayGo/',
  cleanUrls: true,
  lastUpdated: true,
  ignoreDeadLinks: true,
  rewrites(id) {
    if (id.endsWith('.en.md')) {
      return `en/${id.replace(/\.en\.md$/, '.md')}`;
    }
    return id;
  },
  locales: {
    root: {
      label: '简体中文',
      lang: 'zh-CN',
      title: 'ST-Vertex-PayGo',
      description: 'SillyTavern Vertex AI PayGo 接入与费用统计扩展',
      themeConfig: {
        nav: [
          { text: '首页', link: '/' },
          { text: 'GitHub', link: 'https://github.com/jiozhaoyue/ST-Vertex-PayGo' },
        ],
        sidebar: [{ text: '文档', items: [{ text: '项目概览', link: '/' }] }],
        socialLinks: [{ icon: 'github', link: 'https://github.com/jiozhaoyue/ST-Vertex-PayGo' }],
        search: { provider: 'local' },
      },
    },
    en: {
      label: 'English',
      lang: 'en-US',
      link: '/en/',
      title: 'ST-Vertex-PayGo',
      description: 'Vertex AI PayGo integration & token cost tracker for SillyTavern',
      themeConfig: {
        nav: [
          { text: 'Home', link: '/en/' },
          { text: 'GitHub', link: 'https://github.com/jiozhaoyue/ST-Vertex-PayGo' },
        ],
        sidebar: [{ text: 'Docs', items: [{ text: 'Overview', link: '/en/' }] }],
        socialLinks: [{ icon: 'github', link: 'https://github.com/jiozhaoyue/ST-Vertex-PayGo' }],
        search: { provider: 'local' },
      },
    },
  },
});
