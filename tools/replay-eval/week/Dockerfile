FROM qqbot-control:local AS runtime
FROM node:22.23.2-bookworm-slim
WORKDIR /lab
COPY --from=runtime /opt/qq-bridge/node_modules/js-yaml ./node_modules/js-yaml
COPY --from=runtime /opt/qq-bridge/node_modules/argparse ./node_modules/argparse
COPY --from=runtime /opt/qq-bridge/src/free-time.js /opt/qq-bridge/src/sensitive.js ./src/
COPY --from=runtime /opt/qq-bridge/src/workshop ./src/workshop/
COPY *.mjs ./
ENV TZ=Asia/Shanghai
USER node
ENTRYPOINT ["node", "main.mjs"]
