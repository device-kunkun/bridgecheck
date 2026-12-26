FROM node:22-alpine

WORKDIR /app
COPY package.json LICENSE CITATION.cff CHANGELOG.md README.md index.mjs ./
COPY bin ./bin
COPY src ./src
COPY docs ./docs
COPY examples ./examples
COPY test ./test

RUN npm test

ENTRYPOINT ["node", "bin/bridgecheck.mjs"]
CMD ["demo"]
