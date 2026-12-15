# Lên Base mainnet: deploy và đăng ký node

Viết 2026-12-05. Quyết định của owner: ví dev là `0x26875ec1f9FF5986Db5Efb5E2d20CAcc2C8E1965` (@lehuynhnhat, nhận 2,1M premine và cọc node đầu), miniapp đứng tên @lehuynhnhat, launch đề xuất **11/12/2026 00:00 UTC (07:00 giờ VN)**.

Đường deploy đã chạy thử trọn vẹn trên chain local giả Base mainnet (chain ID 8453): deploy 7 contract tốn ~18,7M gas, kiểm tra trước finalize, chạy lại để tiếp tục, finalize, chặn finalize lần hai, premine 2,1M về đúng ví dev. Bytecode này chưa từng chạy trên Base thật.

## Mốc thời gian (launch 11/12)

| Việc | Hạn chót (giờ VN) |
|---|---|
| Deploy + finalize | trước 07:00 7/12 (script bắt buộc launch cách lúc deploy ít nhất 4 ngày) |
| @lehuynhnhat đăng ký node trong app | trước 07:00 8/12 (3 ngày chờ phải xong trước launch) |
| Worker tự kích hoạt node | tự động sau khi đủ 3 ngày, trước launch |
| Lên Vercel Pro | 8/12, trước launch |
| Gia hạn VPS | trước 22/12 |

Muốn launch 10/12 thì phải deploy trước 07:00 6/12 và đăng ký node trước 07:00 7/12: `V4_LAUNCH_TIME = 1796860800`.

## 1. Ví deploy mới (PowerShell, máy mày)

```powershell
Set-Location 'C:\Users\nhath\.gemini\antigravity\scratch\minecast-clean'
node research/v4/keystore.mjs new C:\minecast-keys\mainnet-deployer.json
```

Đặt mật khẩu ≥12 ký tự. Lưu file và mật khẩu ở hai nơi khác nhau. Gửi **0,005 ETH trên Base mainnet** vào địa chỉ nó in ra (dư nhiều so với ~18,7M gas; ETH thừa vẫn ở ví).

## 2. Deploy (dừng trước finalize)

```powershell
$env:V4_RPC_URL = "https://mainnet.base.org"
$env:DEPLOYER_KEYSTORE = "C:\minecast-keys\mainnet-deployer.json"
$env:V4_DEV_WALLET = "0x26875ec1f9FF5986Db5Efb5E2d20CAcc2C8E1965"
$env:V4_LAUNCH_TIME = "1796947200"
Remove-Item Env:DEPLOYER_PRIVATE_KEY, Env:NODE_SIGNING_ADDRESS -ErrorAction SilentlyContinue
node research/v4/deploy-open.mjs
```

Script hỏi mật khẩu keystore, in ví deploy + số dư ETH + ví dev + giờ launch, rồi bắt gõ `8453` mới gửi. Đọc kỹ ví dev và giờ launch trước khi gõ: hai thứ này không đổi được. Lỗi giữa chừng (vd hết ETH) thì nạp thêm và chạy lại đúng lệnh trên: contract đã có sẽ được bỏ qua.

## 3. Kiểm tra độc lập rồi finalize

```powershell
$env:V4_READ_RPC_URL = "https://base-rpc.publicnode.com"
node research/v4/verify-open-deployment.mjs research/v4/build.local/deployment-plan-8453.json before-finalize
```

Phải thấy `"runtimeAndBindingsMatch": true`. Mở trang ví deploy trên basescan.org: đúng 7 giao dịch tạo contract, không có gì khác. Sau đó:

```powershell
node research/v4/deploy-open.mjs finalize
```

Gõ `8453` lần nữa. Bước này không đảo ngược được. Script in ba khối biến môi trường (App, Server, Worker): lưu lại. Sao lưu `research/v4/build.local/deployment-plan-8453.json` (git không theo dõi thư mục này).

## 4. Node trên VPS (user `minecast`)

```bash
cd ~/minecast && git pull
node --input-type=module -e "import {generatePrivateKey,privateKeyToAccount} from 'viem/accounts';import fs from 'node:fs';const k=generatePrivateKey();fs.writeFileSync('/home/minecast/node-mainnet.env','NODE_SIGNING_KEY='+k+'\n',{flag:'wx',mode:0o600});console.log(privateKeyToAccount(k).address)"
```

Lệnh chỉ in **địa chỉ ký**, khoá nằm trong `~/node-mainnet.env` (quyền 600) và không hiện ra. Ghi địa chỉ đó lại cho bước 6. Rồi:

```bash
printf '%s\n' V4_CHAIN_ID=8453 V4_RPC_URL=https://base-rpc.publicnode.com NODE_JOURNAL_DIR=/home/minecast/journal-mainnet >> ~/node-mainnet.env
printf 'V4_DISTRIBUTOR_ADDRESS=%s\n' 0xĐịaChỉDistributor >> ~/node-mainnet.env
grep -E '^SNAPCHAIN_(URL|API_KEY)=' ~/node.env >> ~/node-mainnet.env
mkdir -p ~/journal-mainnet
node --env-file=/home/minecast/node-mainnet.env research/v4/node/open-worker.mjs
```

Thay `0xĐịaChỉDistributor` bằng `V4_DISTRIBUTOR_ADDRESS` ở khối Worker. Worker dùng RPC publicnode thay vì `mainnet.base.org`: ngày 6/12 `mainnet.base.org` trả "request limit reached" cho eth_getLogs, làm worker báo `keeper: RPC Request failed`. Về lâu dài nên dùng RPC riêng có key. Trước khi đăng ký node, lần chạy tay không in gì và thoát êm (đã thử trên chain local: sau đăng ký + 3 ngày, worker tự kích hoạt node từ ngày 0). Thêm vào `crontab -e` (đổi `/usr/bin/node` nếu `which node` ra đường khác):

```
*/10 * * * * cd /home/minecast/minecast && flock -n /tmp/minecast-mainnet.lock /usr/bin/node --env-file=/home/minecast/node-mainnet.env research/v4/node/open-worker.mjs >> /home/minecast/worker-mainnet.log 2>&1
* 0-1 * * * cd /home/minecast/minecast && flock -n /tmp/minecast-mainnet.lock /usr/bin/node --env-file=/home/minecast/node-mainnet.env research/v4/node/open-worker.mjs >> /home/minecast/worker-mainnet.log 2>&1
```

Thông báo hằng ngày (tuỳ chọn): khi `webhookUrl` trong `public/.well-known/farcaster.json` trỏ tới Neynar, thêm vào `crontab -e` để gửi lúc 07:05 (pool ngày mới) và 21:00 giờ VN (số người đào). Script dùng `NEYNAR_API_KEY` trong file env, không có thì dùng `SNAPCHAIN_API_KEY`; log ở `notify.log`.

```
5 0 * * * cd /home/minecast/minecast && /usr/bin/node --env-file=/home/minecast/node-mainnet.env research/v4/node/notify.mjs open >> /home/minecast/notify.log 2>&1
0 14 * * * cd /home/minecast/minecast && /usr/bin/node --env-file=/home/minecast/node-mainnet.env research/v4/node/notify.mjs evening >> /home/minecast/notify.log 2>&1
```

Gửi **0,003 ETH trên Base mainnet** vào địa chỉ ký: nó trả gas kích hoạt và báo cáo hằng ngày. Worker testnet giữ nguyên tới sau launch rồi tắt, vì hai worker cùng dùng một key Neynar.

## 5. Chuyển app sang mainnet

Vercel → project minecast → Settings → Environment Variables: thay toàn bộ `VITE_V4_*` và `V4_*` bằng khối App và Server từ bước 3, rồi redeploy. Từ lúc này app chạy mainnet, bản testnet không còn giao diện. Trước launch app chỉ hiện trạng thái chờ.

## 6. @lehuynhnhat đăng ký node

Ví `0x2687…` cần ~0,0005 ETH trên Base mainnet. Mở miniapp bằng acc @lehuynhnhat → tab Network → **Run a node**: dán địa chỉ ký ở bước 4, Bond `1000000` → ví hỏi approve đúng 1M rồi Register node. Thẻ đổi thành "Your node", hiện giờ bắt đầu tính. Sau 3 ngày worker tự kích hoạt; node tính từ ngày 0. Ví dev còn 1,1M để mở pool sau.

## 7. Miniapp đứng tên @lehuynhnhat

Đăng nhập farcaster.xyz bằng @lehuynhnhat → https://farcaster.xyz/~/developers/mini-apps/manifest → nhập domain (không `https://`) → tạo account association. Gửi ba giá trị `header`, `payload`, `signature` (dữ liệu công khai, không phải khoá) để cập nhật `public/.well-known/farcaster.json`. Chọn domain trước khi ký: association gắn với đúng một domain, đổi domain là phải ký lại và người dùng phải thêm app lại.
