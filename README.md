## Usage

```bash
$ npm install # or pnpm install or yarn install
```

### Learn more on the [Solid Website](https://solidjs.com) and come chat with us on our [Discord](https://discord.com/invite/solidjs)

### Optional: local CORS proxy for images

With [Deno](https://deno.com/) installed, run this command from the project directory in a separate terminal to start [CORS Anywhere](https://github.com/Rob--W/cors-anywhere):

```sh
pnpm cors
```

In **Settings → Media → CORS proxy template**, enter `http://127.0.0.1:42837/?url={url}`. The proxy accepts HTTP and HTTPS origins on `127.0.0.1` at any port. It also accepts `http://localhost:5173` by default; to replace that additional origin, run e.g. `CORS_ORIGIN=http://localhost:4173 pnpm cors`.

## Available Scripts

In the project directory, you can run:

### `npm run dev`

Runs the app in the development mode.<br>
Open [http://localhost:5173](http://localhost:5173) to view it in the browser.

### `npm run build`

Builds the app for production to the `dist` folder.<br>
It correctly bundles Solid in production mode and optimizes the build for the best performance.

The build is minified and the filenames include the hashes.<br>
Your app is ready to be deployed!

## Deployment

Learn more about deploying your application with the [documentations](https://vite.dev/guide/static-deploy.html)
