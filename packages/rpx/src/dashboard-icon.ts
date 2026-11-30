/**
 * White RPX outlines on blue, inlined because the dashboard is a
 * self-contained HTML document with no static asset route.
 *
 * SVG text imports lack TypeScript declarations here. Regression tests keep
 * this source identical to the independently usable rpx-favicon.svg.
 */
const GLYPH = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">
  <rect width="48" height="48" rx="8" fill="#2563EB"/>
  <g fill="#FFFFFF" fill-rule="evenodd" transform="translate(2 14)">
    <path d="M1 3H7.2C11 3 12.8 5 12.8 7.4C12.8 9.3 11.7 10.7 9.9 11.4L13.8 17H9.7L6.4 12H4.2V17H1Z M4.2 5.8V9.3H7C8.7 9.3 9.5 8.7 9.5 7.55C9.5 6.4 8.7 5.8 7 5.8Z"/>
    <path d="M15 3H21.5C25.6 3 27.5 5.2 27.5 7.75C27.5 10.5 25.5 12.5 21.4 12.5H18.3V17H15Z M18.3 5.8V9.7H21.1C23.1 9.7 24.1 9.1 24.1 7.75C24.1 6.4 23.1 5.8 21.1 5.8Z"/>
    <path d="M28.6 3H32.5L35.7 7.8L38.9 3H42.8L37.7 9.8L43.2 17H39.1L35.7 11.9L32.3 17H28.3L33.6 9.8Z"/>
  </g>
</svg>`

export const DASHBOARD_ICON: string = `data:image/svg+xml,${encodeURIComponent(GLYPH)}`
