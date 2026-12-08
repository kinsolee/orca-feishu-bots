// Compact Config Backup & Import view (excludes App Secret; warns about private Webhook URLs).
import { Button, Callout, Card, CodeView, read, Row, Stack, Text, Textarea } from 'orca'
import type { BotProfileSnapshot } from '../types'
import {
  busyAtom,
  clearExportedBackup,
  clearImportDraft,
  exportedBackupJsonAtom,
  formatImportSummary,
  generateConfigBackup,
  importErrorAtom,
  importJsonDraftAtom,
  importResultAtom,
  restoredDraftScopesAtom,
  saveConfigBackupFile,
  setActiveTab,
  submitImportConfig,
  updateImportJsonDraft
} from './state'

export function BackupImportView(props: { bots: readonly BotProfileSnapshot[] }) {
  const busy = read(busyAtom)
  const exportedJson = read(exportedBackupJsonAtom)
  const importDraft = read(importJsonDraftAtom)
  const importResult = read(importResultAtom)
  const importError = read(importErrorAtom)
  const restored = read(restoredDraftScopesAtom).import

  return (
    <Stack gap="sm">
      <Text size="xs" muted>
        导出 JSON 包含 Webhook 路由 URL（请妥善保管），不含 App Secret。
      </Text>

      <Card title="导出配置">
        <Stack gap="sm">
          {props.bots.length === 0 ? (
            <Text size="xs" muted>
              当前暂无可导出的机器人配置。
            </Text>
          ) : (
            <Row gap="xs" wrap>
              <Button
                size="xs"
                variant="outline"
                icon="download"
                disabled={busy}
                onPress={generateConfigBackup}
              >
                {exportedJson ? '重新生成备份' : '生成备份 JSON'}
              </Button>
              {exportedJson ? (
                <Button
                  size="xs"
                  variant="outline"
                  icon="file-text"
                  disabled={busy}
                  onPress={saveConfigBackupFile}
                >
                  保存文件
                </Button>
              ) : null}
              {exportedJson ? (
                <Button size="xs" variant="ghost" disabled={busy} onPress={clearExportedBackup}>
                  收起
                </Button>
              ) : null}
            </Row>
          )}

          {exportedJson ? (
            <CodeView
              label="配置备份 JSON（可直接复制）"
              language="json"
              code={exportedJson}
              maxHeight="md"
              wrap
            />
          ) : null}
        </Stack>
      </Card>

      <Card title="导入配置">
        <Stack gap="sm">
          {restored ? (
            <Text size="xs" muted>
              已恢复上次未提交的导入草稿。
            </Text>
          ) : null}

          <Textarea
            label="粘贴备份 JSON"
            value={importDraft}
            placeholder={'{\n  "schemaVersion": 1,\n  "includesAppSecrets": false,\n  "bots": [...]\n}'}
            rows={6}
            disabled={busy}
            onChange={updateImportJsonDraft}
          />

          {importError ? (
            <Callout tone="danger" icon="error">
              <Text size="xs">{importError}</Text>
            </Callout>
          ) : null}

          {importResult ? (
            <Callout
              tone={importResult.needsAppSecret > 0 ? 'warning' : 'success'}
              icon={importResult.needsAppSecret > 0 ? 'warning' : 'check'}
            >
              <Row justify="between" align="center" gap="xs" wrap>
                <Text size="xs">{formatImportSummary(importResult)}</Text>
                <Button size="xs" variant="outline" onPress={() => setActiveTab('bots')}>
                  查看机器人
                </Button>
              </Row>
            </Callout>
          ) : null}

          <Row justify="end" gap="xs">
            <Button
              size="xs"
              variant="ghost"
              disabled={busy || (!importDraft.trim() && !importError && !importResult)}
              onPress={clearImportDraft}
            >
              清空
            </Button>
            <Button
              size="xs"
              variant="solid"
              tone="accent"
              icon="upload"
              disabled={busy || !importDraft.trim()}
              onPress={submitImportConfig}
            >
              导入配置
            </Button>
          </Row>
        </Stack>
      </Card>
    </Stack>
  )
}
