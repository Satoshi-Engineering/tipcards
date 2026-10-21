import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import process, { argv, stdout } from 'node:process'

const SUCCESS_ICON = '\u001b[32m✓\u001b[0m'
const ERROR_ICON = '\u001b[31m✗\u001b[0m'

const PLAYWRIGHT_IMAGE_PATTERN = /mcr\.microsoft\.com\/playwright:v(?<version>\d+\.\d+\.\d+)(?<suffix>-[a-z0-9.-]+)/g
const NODE_IMAGE_PATTERN = /\bnode:(?<version>[a-z0-9.]+)(?<suffix>(?:-[a-z0-9.-]+)?)/g

// Main workflow
main()

function main() {
  const expectedVersions = readExpectedVersions()
  const imageFilePaths = getImageFilePaths()
  const checks = createImageChecks(expectedVersions)

  stdout.write('\nImage versions\n\n')

  if (argv.includes('--update')) {
    updateImages(imageFilePaths, expectedVersions)
  }

  const results = checkImages(imageFilePaths, checks)
  reportSummary(results.every(Boolean))
}

// Image update helpers
function updateImages(imageFilePaths, expectedVersions) {
  const replacements = [
    [PLAYWRIGHT_IMAGE_PATTERN, `mcr.microsoft.com/playwright:v${expectedVersions.Playwright}$<suffix>`],
    [NODE_IMAGE_PATTERN, `node:${expectedVersions.Node}$<suffix>`],
  ]

  for (const path of imageFilePaths) {
    updateImageFile(path, replacements)
  }
}

function updateImageFile(path, replacements) {
  const currentContent = readFileSync(path, 'utf8')
  const updatedContent = replacements.reduce(
    (content, [pattern, replacement]) => content.replace(pattern, replacement),
    currentContent,
  )

  if (updatedContent === currentContent) {
    return
  }

  writeFileSync(path, updatedContent)
  stdout.write(`  ↻ Updated ${path}\n`)
}

// Image check helpers
function checkImages(imageFilePaths, checks) {
  const imageConfig = imageFilePaths
    .map(path => readFileSync(path, 'utf8'))
    .join('\n')

  return checks.map(check => checkImageVersion(imageConfig, check))
}

function checkImageVersion(imageConfig, check) {
  const { name, pattern, expectedVersion, source } = check
  const imageVersions = [...imageConfig.matchAll(pattern)].map(match => match.groups.version)
  const error = getVersionError(imageVersions, check)

  if (error) {
    stdout.write(`  ${ERROR_ICON} ${name}: ${error}\n`)
    return false
  }

  stdout.write(`  ${SUCCESS_ICON} ${name} ${expectedVersion} (${source})\n`)
  return true
}

function getVersionError(imageVersions, { expectedVersion, source }) {
  if (imageVersions.length === 0) {
    return `no image found (expected ${expectedVersion} from ${source})`
  }

  const mismatchedVersions = [...new Set(imageVersions.filter(version => version !== expectedVersion))]
  if (mismatchedVersions.length > 0) {
    return `expected ${expectedVersion} (${source}); found ${mismatchedVersions.join(', ')}`
  }

  return null
}

function reportSummary(allVersionsMatch) {
  if (allVersionsMatch) {
    stdout.write('\nAll image versions match.\n\n')
    return
  }

  stdout.write('\nCheck image definitions and run: npm run image-versions:update\n\n')
  process.exitCode = 1
}

// Configuration helpers
function readExpectedVersions() {
  const packageLock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
  return {
    Playwright: packageLock.packages['node_modules/@playwright/test'].version,
    Node: readNodeVersion(),
  }
}

function readNodeVersion() {
  const version = readFileSync('.nvmrc', 'utf8').trim().replace(/^v/, '')
  if (/^\d+\.\d+\.\d+$/.test(version)) {
    return version
  }

  process.stderr.write(`${ERROR_ICON} .nvmrc must specify an exact Node version, for example v24.21.0\n`)
  process.exit(1)
}

function getImageFilePaths() {
  return [
    '.gitlab-ci.yml',
    'compose.yml',
    ...readdirSync('gitlab-ci').filter(fileName => fileName.endsWith('.yml')).map(fileName => `gitlab-ci/${fileName}`),
    ...readdirSync('scripts/docker').filter(fileName => fileName.endsWith('.sh')).map(fileName => `scripts/docker/${fileName}`),
  ]
}

function createImageChecks(expectedVersions) {
  return [
    {
      name: 'Playwright',
      pattern: PLAYWRIGHT_IMAGE_PATTERN,
      source: 'package-lock.json',
      expectedVersion: expectedVersions.Playwright,
    },
    {
      name: 'Node',
      pattern: NODE_IMAGE_PATTERN,
      source: '.nvmrc',
      expectedVersion: expectedVersions.Node,
    },
  ]
}
