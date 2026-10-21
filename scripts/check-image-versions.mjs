import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { argv, stdout } from 'node:process'

const PLAYWRIGHT_IMAGE_VERSION_PATTERN = /mcr\.microsoft\.com\/playwright:v(\d+\.\d+\.\d+)-/g
const PLAYWRIGHT_IMAGE_PATTERN = /mcr\.microsoft\.com\/playwright:v\d+\.\d+\.\d+-([a-z0-9.-]+)/g
const NODE_IMAGE_VERSION_PATTERN = /\bnode:([a-z0-9.]+)(?:-[a-z0-9.-]+)?/g
const NODE_IMAGE_PATTERN = /\bnode:[a-z0-9.]+((?:-[a-z0-9.-]+)?)/g

const packageLock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
const nodeVersion = readFileSync('.nvmrc', 'utf8').trim().replace(/^v/, '')
if (!/^\d+\.\d+\.\d+$/.test(nodeVersion)) {
  throw new Error('.nvmrc must specify an exact Node version, for example v24.21.0')
}

const imageFilePaths = [
  '.gitlab-ci.yml',
  'compose.yml',
  ...readdirSync('gitlab-ci').filter(fileName => fileName.endsWith('.yml')).map(fileName => `gitlab-ci/${fileName}`),
  ...readdirSync('scripts/docker').filter(fileName => fileName.endsWith('.sh')).map(fileName => `scripts/docker/${fileName}`),
]
const expectedVersions = {
  Playwright: packageLock.packages['node_modules/@playwright/test'].version,
  Node: nodeVersion,
}
const checks = [
  ['Playwright', PLAYWRIGHT_IMAGE_VERSION_PATTERN],
  ['Node', NODE_IMAGE_VERSION_PATTERN],
]

if (argv.includes('--update')) {
  updateImages()
}

checkImages()
stdout.write('Playwright images match package-lock.json; Node images match .nvmrc\n')

function updateImages() {
  const replacements = [
    [PLAYWRIGHT_IMAGE_PATTERN, `mcr.microsoft.com/playwright:v${expectedVersions.Playwright}-$1`],
    [NODE_IMAGE_PATTERN, `node:${expectedVersions.Node}$1`],
  ]

  for (const path of imageFilePaths) {
    const currentContent = readFileSync(path, 'utf8')
    const updatedContent = replacements.reduce(
      (content, [pattern, replacement]) => content.replace(pattern, replacement),
      currentContent,
    )

    if (updatedContent !== currentContent) {
      writeFileSync(path, updatedContent)
      stdout.write(`Updated ${path}\n`)
    }
  }
}

function checkImages() {
  const imageConfig = imageFilePaths
    .map(path => readFileSync(path, 'utf8'))
    .join('\n')

  for (const [name, imagePattern] of checks) {
    const expectedVersion = expectedVersions[name]
    const imageVersions = [...imageConfig.matchAll(imagePattern)].map(match => match[1])

    if (imageVersions.length === 0) {
      throw new Error(`No ${name} image found`)
    }

    if (imageVersions.some(imageVersion => imageVersion !== expectedVersion)) {
      throw new Error(
        `${name} expected version ${expectedVersion} does not match image versions: ${imageVersions.join(', ')}\n`
        + 'Run "npm run image-versions:update" to update the images.',
      )
    }
  }
}
