import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export function restore(directory) {
  const source = resolve(directory)
  const recovery = dirname(source)
  const home = dirname(recovery)
  if (basename(recovery) !== 'scrub-recovery' || !/^[0-9a-f-]{36}$/.test(basename(source)) ||
      lstatSync(recovery).isSymbolicLink() || lstatSync(source).isSymbolicLink() || !existsSync(join(source, 'plan.json'))) {
    throw new Error('Expected one scrub-recovery operation directory')
  }
  const moves = []
  function collect(parts, depth) {
    const path = join(source, ...parts)
    const stats = lstatSync(path, { throwIfNoEntry: false })
    if (!stats) return
    if (stats.isSymbolicLink()) throw new Error('Linked recovery path')
    const destination = join(home, ...parts)
    const existing = lstatSync(destination, { throwIfNoEntry: false })
    if (existing?.isSymbolicLink()) throw new Error('Linked destination')
    if (depth > 0) {
      if (!stats.isDirectory() || (existing && !existing.isDirectory())) throw new Error('Invalid directory')
      for (const entry of readdirSync(path)) collect([...parts, entry], depth - 1)
      return
    }
    if (existing) throw new Error('Refusing to overwrite ' + destination)
    if (parts[0] === 'attachments') {
      if (!stats.isFile() || parts[1] !== 'v1' || !['objects', 'file-objects'].includes(parts[2]) ||
          !/^[a-f0-9]{64}$/.test(parts[4]) || parts[3] !== parts[4].slice(0, 2)) throw new Error('Invalid attachment')
    } else if (!stats.isDirectory()) throw new Error('Invalid session directory')
    moves.push({ path, destination })
  }
  collect(['attachments'], 4)
  collect(['sessions'], 2)
  for (const { path, destination } of moves) {
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 })
    if (lstatSync(destination, { throwIfNoEntry: false })) throw new Error('Destination changed')
    renameSync(path, destination)
  }
  return moves.length
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw new Error('Pass a recovery directory after stopping Harness')
  console.log('Restored items:', restore(process.argv[2]))
}
