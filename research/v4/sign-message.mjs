// Signs a text message with an encrypted keystore (personal_sign), e.g. Basescan's "Verify Address Ownership"
// with "Sign Message Manually". Signs text only, never a transaction.
//   node research/v4/sign-message.mjs C:\minecast-keys\mainnet-deployer.json
import readline from 'node:readline/promises'
import { keystoreAccount } from './keystore.mjs'

if (!process.argv[2]) throw Error('Pass the keystore file')
const account = await keystoreAccount(process.argv[2])
const prompt = readline.createInterface({ input: process.stdin, output: process.stdout })
const message = (await prompt.question('Paste the exact message to sign: ')).trim()
prompt.close()
if (!message) throw Error('Empty message; nothing signed')
console.log(`Address:   ${account.address}\nSignature: ${await account.signMessage({ message })}`)
