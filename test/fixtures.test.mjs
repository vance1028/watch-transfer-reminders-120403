import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const bytes = name => readFile(new URL('../' + name, import.meta.url))
test('资料保留设备差异和台架记录', async () => {
  const d = JSON.parse(await bytes('data/inputs.json'))
  const [oldNotice,revised]=d.notices
  assert(Date.parse(revised.boarding)<Date.parse(oldNotice.boarding))
  const f=new Intl.DateTimeFormat('fr-FR',{timeZone:d.devices[0].zone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'})
  assert.equal(f.format(new Date('2026-10-25T00:26:00Z')),f.format(new Date('2026-10-25T01:26:00Z')))
  const full=Buffer.from(d.uart.join(''),'hex')
  assert.equal(full.readUInt16BE(0),full.length-2)
  assert.deepEqual(JSON.parse(full.subarray(2)),d.replies[1])
  assert(Date.parse(d.delivery[1].at)>Date.parse(d.contact[0].end))
})
