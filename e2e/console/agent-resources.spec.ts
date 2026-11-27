import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

test.use({ actionTimeout: 10_000 });

test('manages skills and MCP servers separately from role bindings', async ({ page }, run) => {
  await page.goto('/agents/backend');
  await page.getByLabel('Admin token').fill('test-admin-token');
  await page.getByRole('button', { name: 'Sign in' }).click();

  const skills = page.getByRole('region', { name: 'Skills', exact: true });
  const claude = skills.getByRole('checkbox', { name: /fixture-claude-skill/ });
  const codex = skills.getByRole('checkbox', { name: /fixture-codex-skill/ });
  await claude.check();
  await expect(codex).toHaveCount(0);
  await page.getByRole('radio', { name: 'Codex CLI' }).check();
  await expect(codex).toBeVisible();
  await expect(skills.getByText('Unavailable', { exact: true })).toBeVisible();
  await claude.click();
  await expect(claude).toHaveCount(0);
  await page.getByRole('radio', { name: 'Claude Code' }).check();
  await expect(codex).toHaveCount(0);

  await skills.getByRole('button', { name: 'Manage skills' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('~/.claude/skills', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Import fixture-claude-skill', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Delete fixture-claude-skill' })).toBeVisible();

  await dialog.getByRole('button', { name: 'New skill' }).click();
  await dialog.getByLabel('Name', { exact: true }).fill('console-created-skill');
  await dialog.getByLabel('SKILL.md').fill('---\ndescription: Created from the console\n---\n');
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Delete console-created-skill' })).toBeVisible();

  const folder = run.outputPath('console-imported-skill');
  mkdirSync(join(folder, 'reference'), { recursive: true });
  writeFileSync(join(folder, 'SKILL.md'), '---\ndescription: Imported from the console\n---\n');
  writeFileSync(join(folder, 'reference', 'evidence.bin'), Buffer.from([0, 255, 128]));
  await dialog.getByRole('button', { name: 'Import', exact: true }).click();
  await dialog.getByLabel('Skill folder').setInputFiles(folder);
  await dialog.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Delete console-imported-skill' })).toBeVisible();
  page.once('dialog', (confirmation) => confirmation.accept());
  await dialog.getByRole('button', { name: 'Delete console-created-skill' }).click();
  await expect(dialog.getByRole('button', { name: 'Delete console-created-skill' })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Close' }).click();

  await page.getByRole('radio', { name: 'Codex CLI' }).check();
  await expect(codex).toBeVisible();
  await expect(claude).toBeVisible();
  await skills.getByRole('checkbox', { name: /console-imported-skill/ }).check();
  const mcp = page.getByRole('region', { name: 'MCP servers', exact: true });
  await mcp.getByRole('button', { name: 'Manage MCP servers' }).click();
  await dialog.getByRole('button', { name: 'New MCP server' }).click();
  await expect(dialog.getByRole('button', { name: 'Add', exact: true })).toBeInViewport({ ratio: 1 });
  await dialog.getByLabel('Name', { exact: true }).fill('console-created-mcp');
  await dialog.getByLabel('Command', { exact: true }).fill('node');
  await dialog.getByLabel('Arguments (JSON array)').fill('["server.js"]');
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Delete console-created-mcp' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Import', exact: true }).click();
  await dialog.getByLabel('Or paste MCP JSON').fill(
    JSON.stringify({
      mcpServers: {
        'console-imported-mcp': { command: 'node', args: ['server.js'] },
      },
    }),
  );
  await dialog.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Delete console-imported-mcp' })).toBeVisible();
  page.once('dialog', (confirmation) => confirmation.accept());
  await dialog.getByRole('button', { name: 'Delete console-created-mcp' }).click();
  await expect(dialog.getByRole('button', { name: 'Delete console-created-mcp' })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Close' }).click();

  await mcp.getByRole('checkbox', { name: /console-imported-mcp/ }).check();
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByTestId('role-status')).toHaveText('Draft v2');
  await page.reload();
  await expect(skills.getByRole('checkbox', { name: /console-imported-skill/ })).toBeChecked();
  await expect(mcp.getByRole('checkbox', { name: /console-imported-mcp/ })).toBeChecked();
  await mcp.getByRole('button', { name: 'Manage MCP servers' }).click();
  page.once('dialog', (confirmation) => confirmation.accept());
  await dialog.getByRole('button', { name: 'Delete console-imported-mcp' }).click();
  await expect(dialog.getByRole('alert')).toContainText('backend');
  await dialog.getByRole('button', { name: 'Close' }).click();
  await page.getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(page.getByTestId('role-status')).toHaveText(/Published v1/);

  await page.setViewportSize({ width: 390, height: 844 });
  await skills.getByRole('button', { name: 'Manage skills' }).click();
  await expect(dialog).toBeInViewport({ ratio: 1 });
  await dialog.getByRole('button', { name: 'Close' }).click();
});
