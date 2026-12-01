FROM oven/bun:1-alpine

ARG OPENCODE_VERSION=latest

RUN apk add --no-cache ca-certificates git python3

USER bun
ENV HOME=/home/bun
ENV BUN_INSTALL=/home/bun/.bun
ENV BUN_INSTALL_BIN=/home/bun/.bun/bin
ENV PATH="/home/bun/.bun/bin:${PATH}"

RUN mkdir -p /home/bun/.bun/bin /home/bun/plugin \
    && bun add -g --trust "@opencode/cli@${OPENCODE_VERSION}"

WORKDIR /home/bun/plugin
COPY --chown=bun:bun . .

CMD ["python3", "/home/bun/plugin/scripts/test-load.py"]
