import { expect, test } from '@playwright/test';
import { installFixtures, serializeAttributesRaw } from './admin-fixtures';

// An attribute value that looks like a heading has to stay an attribute value.
const SOURCE = '# Title\n\n<h1 id="raw">Raw title</h1>\n\n<p title="<h1 data-probe=1 x=>">hover</p>\n\n## Section';

for (const raw of [false, true]) test(`the skill preview lowers headings without touching attribute values${raw ? ' in an older browser' : ''}`, async ({ page }) => {
  if (raw) await serializeAttributesRaw(page);
  await installFixtures(page);
  await page.goto('/admin/library/skills/design-fixture');
  await page.getByRole('textbox', { name: 'Skill manifest' }).fill(SOURCE);
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  const preview = page.getByRole('region', { name: 'Rendered Markdown preview' });
  await expect(preview.locator('h1')).toHaveCount(0);
  await expect(preview.locator('h2[data-source-heading="1"]')).toHaveText(['Title', 'Raw title']);
  await expect(preview.locator('h2:not([data-source-heading])')).toHaveText(['Section']);
  await expect(preview.getByText('hover', { exact: true })).toHaveAttribute('title', '<h1 data-probe=1 x=>');
  await expect(preview.locator('[data-probe]')).toHaveCount(0);
});
