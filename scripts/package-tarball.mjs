import { readFile, writeFile } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'

// Wraps the packaged executable in the release hosting service's tarball: one
// regular file at the root. Written by hand (fixed mtime, owner and mode) so a
// rebuild of the same tag reproduces the published sha256 on any tar flavour.
const BINARY = 'pi-acp'
const TARGET = 'x86_64-unknown-linux-gnu'
const SOURCE = `dist/${BINARY}`
const MODE = 0o755
const BLOCK_SIZE = 512
const END_OF_ARCHIVE_BLOCKS = 2

const { version } = JSON.parse(await readFile('package.json', 'utf8'))
const data = await readFile(SOURCE)

const header = Buffer.alloc(BLOCK_SIZE)
const writeOctal = (offset, length, value) =>
  header.write(value.toString(8).padStart(length - 1, '0'), offset, 'ascii')
header.write(BINARY, 0, 'ascii')
writeOctal(100, 8, MODE)
writeOctal(108, 8, 0) // uid
writeOctal(116, 8, 0) // gid
writeOctal(124, 12, data.length)
writeOctal(136, 12, 0) // mtime
header.write('0', 156, 'ascii') // regular file
header.write('ustar\u000000', 257, 'ascii')
header.fill(' ', 148, 156)
const checksum = header.reduce((sum, byte) => sum + byte, 0)
header.write(`${checksum.toString(8).padStart(6, '0')}\u0000 `, 148, 'ascii')

const body = Buffer.alloc(Math.ceil(data.length / BLOCK_SIZE) * BLOCK_SIZE)
data.copy(body)
const tarball = Buffer.concat([header, body, Buffer.alloc(END_OF_ARCHIVE_BLOCKS * BLOCK_SIZE)])
await writeFile(`dist/${BINARY}-v${version}-${TARGET}.tar.gz`, gzipSync(tarball))
