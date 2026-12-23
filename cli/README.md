## CLI transfer tool
### Prerequisites
The cli is built by NodeJS. So you must install NodeJS >= 22. Recommended [Node 22 LTS](https://nodejs.org/en/download) . 

If you already have nodejs installed, you need to install the project's npm dependencies.
```
npm install
```
If everything is installed successfully, you can run the cli.

### Usage
```bash
// method one (Recommend)
npm run transfer

// method two
node ./cli/index.js transfer

// method three
node ./cli/index.js transfer <blockchain> <sender> <receiver> <amount> -k <privateKey> -t <ftoken> -n <mainnet | testnet> -r <rpc> -y
```
### Arguments
```bash
blockchain # value is sui / near / aptos / solana / ton 
sender     # value is sender address 
receiver   # value is receiver address 
amount     # value is transfer amount, or `max` (Sui only, any case) to send everything that can be sent
```

### Flags
```bash
--privateKey, -k  # value is private key
--network, -n     # value is mainnet or testnet
--token, -t       # value is fungible token contract address. Default is native token (Optional)
--rpc, -r         # value is a custom RPC URL. (Optional) Only use a node you trust: the node supplies balances, gas price and token decimals, and the CLI only limits them (see below).
--memo, -m        # TON memo value. (Optional)
--decimals        # Sui token decimals, checked against the node (see below). (Optional)
--yes, -y         # automatic yes to prompts. (Optional) Skips every confirmation, including the last one before signing (amount and gas, see below); only use -y with a node you trust.
```

### Sui: Coin objects and address balance
The `sui` command transfers from the sender's whole balance, i.e. Coin objects **and** the address balance (Sui SIP-58). The balance split is printed before sending, for example `Balance: 1.2 USDT (coin objects 0.7 + address balance 0.5)`.
- SUI: the address balance is used first, like for tokens. When it covers the amount plus gas, only the address balance is spent and Coin objects are not touched; when it covers gas but not the amount, what it holds beyond the gas budget is used and topped up with Coin objects, and what is left stays in the Coin. Gas is paid from the address balance in both cases. When the address balance cannot pay gas (or is empty), gas is paid with the gas coin as before: the node merges all SUI Coin objects (and any address balance) into one.
- Tokens: the address balance is used first and topped up with Coin objects when it is not enough. The receiver always receives a Coin object.
- **`max` (Sui only)**: pass `max` as the amount (command line or at the amount prompt) to send everything. The exact amount is worked out from the live balance and gas budget and shown before signing, in human units and in the smallest unit (`Max: sending 1.197012 SUI = 1197012000 MIST`); unless `-y` is given you are asked to confirm that exact amount. Any other chain rejects it with `max is only supported for Sui`. If the node does not report the Coin / address balance split (SUI or token), `max` is refused; enter the amount instead.
  - SUI: when the address balance pays gas, the amount is address balance + all Coin objects − the gas budget the node asks for (the same budget used to check the amount; the usual limits on gas still apply). The budget is first probed, then the real transaction (which may merge Coin objects and so be cheaper or dearer) is built; if its budget differs from the one reserved, in either direction, the amount is worked out again for the real budget and the transaction rebuilt (at most 3 builds of the real transaction after the 1 MIST probe, so the node simulates at most 4 times). If it still does not settle and the last budget is below the reserve, that last transaction is sent and the confirmation shows the reserve, the real budget and the least that stays at the source after the fee (reserve − budget); if the last budget is above the reserve, nothing is sent. Every number shown before signing (amount, budget) is that of the transaction that is signed. If the balance does not exceed the gas budget, nothing is sent.
  - Tokens: the amount is the whole token balance (address balance + all Coin objects). Gas is paid in SUI and does not reduce the token amount, so the sender needs some SUI. If the node does not report the Coin / address balance split, `max` is refused (nothing is sent); enter the amount instead.
  - After a SUI `max`, a small remainder (about the gas budget minus the gas actually charged, roughly 0.002 SUI) stays with the sender, because the budget is reserved up front and only the real fee is deducted. Where it lands depends on how gas was paid: when the address balance pays gas (the usual case, no Coin objects left over), it stays in the address balance and the Coin objects are emptied; on the gas coin path (address balance empty or too small to pay gas, or the node reports no split) the node merges the Coin objects into one and the remainder stays in that single Coin (or goes to the address balance if there is one). On the gas coin path `max` counts the Coin objects only, so any address balance is left in place.
- Token decimals decide how many base units an amount becomes, so the CLI prints `Sending <amount> <symbol> = <base units> base units (decimals = N, coinType = …)` before signing. The decimals come from the node you connect to (`-r`), so a lying node could make you send 10^6 times too much. Therefore:
  - Without `-y` you are always asked to confirm that line (amount, base units, decimals, symbol, coin type) before anything is signed; the prompt also says whether the decimals are vouched for by `--decimals` or the built in list, or come from the node alone.
  - With `-y` the token is only sent when the node's decimals agree with a value you vouch for: either `--decimals N` (the value you checked, e.g. from the token's documentation), or the built in list (USDC / USDT on mainnet and testnet, all 6 decimals; see `KNOWN_TOKEN_DECIMALS` in `cli/sui.js` for the coin types). If neither exists the transfer is refused.
  - If the node disagrees with `--decimals` or with the built in list the transfer is refused, with or without `-y`.
  - `max` does not depend on the decimals, so it needs no `--decimals`.
- Before signing, the CLI builds the transaction and checks what the node returned: the gas budget (at most 0.1 SUI, plus, when the node pays gas with SUI Coin objects, 1000 gas units × gas price for every chosen Coin beyond the first; the node puts all of them, up to 256, into the payment) and price (at most 10000 MIST, about 10× today's reference price, and in practice at most twice the reference price the node reports: min(2 × reference price, 10000); the 10000 cap is fixed in the code, since the reported price comes from the same node), that the sender and the gas owner are your address, that the transaction expires within about an epoch and is only valid on the chain of the selected `--network` (chain id fixed in the code; a transaction paying gas from the address balance must carry such a window), and that it contains exactly the planned commands, inputs, amounts and the one receiver you gave. Every Coin object the node lists for a token must be a Coin of that token, and a token transfer that only uses Coin objects starts with `0x2::coin::value<token>` on the first one, so the chain itself aborts (only gas is lost) if the node mislabeled a Coin of another token. The checks cover SUI and token transfers; anything unexpected aborts before signing. The gas budget and price are shown before signing (`Gas: budget … SUI at … MIST per unit`); the fee charged is at most the budget. For Sui the CLI asks only once, after these checks and before anything is signed (SUI or token, fixed amount or `max`); with `-y` the same lines (network, from, to, amount, gas) are printed and nothing is asked:

  ```
  Network: testnet
  From:    0x4a30…a1cb
  To:      0x9d7e…a77e
  Sending 0.01 SUI
  Gas: budget 0.002988 SUI at 1000 MIST per unit (the fee charged is at most the budget)
  Sign and send? (Y/n)
  ```

  Other chains keep the summary confirmation shown before the transfer starts.
- If a transfer times out and the result is unknown, look the transaction up in the explorer before retrying.

### RPC Node Notice
> The default RPC endpoints built into the CLI are public nodes that may be subject to rate limiting or require no authentication. For production use, it is recommended to register your own API key with the corresponding blockchain RPC provider and pass your custom RPC URL via the `-r` flag:
> ```bash
> node ./cli/index.js transfer <blockchain> <sender> <receiver> <amount> -r <your-custom-rpc-url>
> ```

### Security Notice
> **Warning:** Avoid passing your private key via the `-k` flag in production. Command-line arguments are visible in shell history (`~/.bash_history`, `~/.zsh_history`) and process listings (`ps aux`), which may expose your key to other users on the same machine.
>
> **Recommended:** Omit the `-k` flag and enter your private key through the interactive prompt instead — the input will be masked and will not be logged.