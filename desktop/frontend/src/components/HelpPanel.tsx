import { lazy } from 'react';
import { Markdown } from '../markdown';
import { useLocale, useText } from '../locale';

const EnglishGuide = lazy(async () => {
  const { default: text } = await import('../../../../docs/guide.en.md?raw');
  return { default: () => <Markdown text={text} /> };
});

const ChineseGuide = lazy(async () => {
  const { default: text } = await import('../../../../docs/guide.zh-CN.md?raw');
  return { default: () => <Markdown text={text} /> };
});

export function HelpPanel() {
  const locale = useLocale();
  const t = useText();
  return <>
    <p className="sheet-note">{t('帮助内容随界面语言切换。', 'The help guide follows the interface language.')}</p>
    {locale === 'zh' ? <ChineseGuide /> : <EnglishGuide />}
  </>;
}
