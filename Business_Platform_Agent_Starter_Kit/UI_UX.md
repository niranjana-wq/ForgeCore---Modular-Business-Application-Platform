# UI/UX and theme proposal — confirm before implementation
Design direction: calm, professional, minimal, information-dense where needed; simple employee mode. Light and dark themes, system preference default. Brand name and logo remain undecided.

| Token | Light | Dark |
|---|---|---|
| Background | #F6F8FC | #101827 |
| Surface | #FFFFFF | #182235 |
| Text | #172033 | #F1F5F9 |
| Muted text | #526178 | #AAB8CC |
| Primary | #2459C4 | #8AB4FF |
| Success | #16734B | #63D6A0 |
| Warning | #925400 | #F6C66B |
| Error | #B42318 | #FF9A91 |
| Border | #D7DFEA | #34435A |

Use semantic tokens, 4/8px spacing, 8–12px radius, system fonts with Tamil fallback, 14–16px body text, 44px minimum mobile touch targets. Verify WCAG AA contrast, focus, keyboard and screen-reader behavior; do not rely on color alone.
Desktop/web: collapsible module sidebar, workspace switcher, global search, main content, contextual detail panel. Android: bottom navigation Home, Work, Capture, Inbox, More; large capture and attendance actions. Shared component library: buttons, fields, tables, cards, status, dialogs, empty/loading/error states, offline banner and sync indicator.
Primary flow: sign in → select workspace → dashboard → module → record → action. AI flow: capture → preview source → extracted fields → resolve uncertainty → approve → receipt. Admin flow: module catalogue → dependencies/permissions → preview → enable. Never hide cloud cost or upload destination; show worker availability and queued jobs.
Support responsive layouts, localization, date/time/number formats, reduced motion and accessible charts. Test 360px mobile, tablet and desktop widths. Owner must approve palette, navigation and wireframes before UI implementation.
