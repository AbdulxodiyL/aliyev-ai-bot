FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# node:22-bookworm-slim da uid=1000 ("node") foydalanuvchi allaqachon mavjud
USER node
ENV HOME=/home/node \
    PATH=/home/node/.local/bin:$PATH \
    PORT=7860 \
    NODE_ENV=production

WORKDIR $HOME/app

COPY --chown=node:node package.json package-lock.json* ./
RUN npm install --omit=dev --ignore-scripts

COPY --chown=node:node . .

EXPOSE 7860

CMD ["node", "src/bot.js"]
