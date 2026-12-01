import { constants, copyFile } from 'node:fs/promises'

const template = new URL('../config/service-config.example.js', import.meta.url)
const local = new URL('../src/lib/service-config.local.js', import.meta.url)
try {
  await copyFile(template, local, constants.COPYFILE_EXCL)
} catch (error) {
  if (error.code !== 'EEXIST') throw error
}
