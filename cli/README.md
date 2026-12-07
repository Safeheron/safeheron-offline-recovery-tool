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
amount     # value is transfer amount
```

### Flags
```bash
--privateKey, -k  # value is private key
--network, -n     # value is mainnet or testnet
--token, -t       # value is fungible token contract address. Default is native token (Optional)
--rpc, -r         # value is a custom RPC URL. (Optional)
--memo, -m        # TON memo value. (Optional)
--yes, -y         # automatic yes to prompts. (Optional)
```

### Sui: Coin objects and address balance
The `sui` command transfers from the sender's whole balance, i.e. Coin objects **and** the address balance (Sui SIP-58). The balance split is printed before sending, for example `Balance: 1.2 USDT (coin objects 0.7 + address balance 0.5)`.
- SUI: the address balance is used first, like for tokens. When it covers the amount plus gas, only the address balance is spent and Coin objects are not touched; when it covers gas but not the amount, what it holds beyond the gas budget is used and topped up with Coin objects, and what is left stays in the Coin. Gas is paid from the address balance in both cases. When the address balance cannot pay gas (or is empty), gas is paid with the gas coin as before: the node merges all SUI Coin objects (and any address balance) into one. To send everything, send the total minus the gas budget; if the amount is too large the error message says the maximum you can send.
- Tokens: the address balance is used first and topped up with Coin objects when it is not enough. The receiver always receives a Coin object.
- Token decimals decide how many base units an amount becomes, so the CLI prints `Sending <amount> <symbol> = <base units> base units (decimals = N, coinType = …)` before signing. The decimals come from the node you connect to (`-r`), so only use a node you trust.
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