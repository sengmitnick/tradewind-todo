import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { workflowAgentId as exampleId } from '../config/service-config.example.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const source = join(root, 'src')
const filename = 'tradewind-todo.aix'
function pack(input, output) {
  execFileSync('aix', ['pack', input, '-o', output], { stdio: 'inherit' })
}

if (process.argv.includes('--public')) {
  if (exampleId !== '') throw new Error('公开配置模板中的 workflowAgentId 必须为空')
  const staging = mkdtempSync(join(tmpdir(), 'tradewind-share-'))
  try {
    // Only project sources tracked by Git are eligible for the shareable bundle.
    const files = execFileSync('git', ['ls-files', '-z', '--', 'src/'], { cwd: root, encoding: 'utf8' })
    for (const file of files.split('\0').filter(Boolean)) {
      if (file === 'src/lib/service-config.local.js') throw new Error('本地配置已被 Git 跟踪，请先取消暂存')
      const target = join(staging, file)
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(join(root, file), target)
    }
    copyFileSync(join(root, 'config/service-config.example.js'), join(staging, 'src/lib/service-config.local.js'))
    pack(join(staging, 'src'), join(staging, filename))
    copyFileSync(join(staging, filename), join(root, filename))
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
} else {
  await import('./init-service-config.js')
  const output = resolve(root, 'output')
  mkdirSync(output, { recursive: true })
  pack(source, join(output, filename))
}
