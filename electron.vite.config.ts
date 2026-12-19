import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

/** 内置 OAuth 凭据：打包版运行时读不到环境变量，必须改为构建时注入（scripts/lib/oauth-env.sh 提供值）。
 *  只在构建环境里真的设了该变量时才 define —— 置空串会短路 src/main/oauth/index.ts 的
 *  `BUILTIN ?? 运行时env ?? ''` 回退链，让运行时覆盖失效。 */
function builtinCredentialDefines(): Record<string, string> {
  const defines: Record<string, string> = {}
  for (const key of [
    'LINKTO_BUILTIN_MS_CLIENT_ID',
    'LINKTO_BUILTIN_GOOGLE_CLIENT_ID',
    'LINKTO_BUILTIN_GOOGLE_CLIENT_SECRET'
  ]) {
    const value = process.env[key]
    if (value) defines[`process.env.${key}`] = JSON.stringify(value)
  }
  return defines
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    define: builtinCredentialDefines(),
    resolve: {
      alias: {
        '@shared': resolve(__dirname, 'src/shared'),
        '@main': resolve(__dirname, 'src/main')
      }
    },
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          // MIME 解析专用 utilityProcess（重邮件解析不阻塞主进程）
          'parse-worker': resolve(__dirname, 'src/main/parse-worker.ts'),
          // PDF 文本层提取专用 utilityProcess（pdfjs-dist 作为外部依赖在运行时加载）
          'pdf-worker': resolve(__dirname, 'src/main/attachments/pdf-worker.ts'),
          // Word / Excel / PowerPoint 正文提取专用 utilityProcess（解压 + XML 抽取不占主进程）
          'office-worker': resolve(__dirname, 'src/main/attachments/office-worker.ts')
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: { '@shared': resolve(__dirname, 'src/shared') }
    }
  },
  renderer: {
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@shared': resolve(__dirname, 'src/shared'),
        '@': resolve(__dirname, 'src/renderer/src')
      }
    },
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
          settings: resolve(__dirname, 'src/renderer/settings.html')
        }
      }
    }
  }
})
