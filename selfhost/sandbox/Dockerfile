# The computer Agent mode works on: HackerAI's own Kali image plus its
# "Remote Control" client, built from this repository.
FROM hackerai/sandbox@sha256:d00f2c023977f57fc3fa6effc6ea41de28d445170bfa2314564e5eab2ef03976
USER root
COPY packages/local /opt/hackerai-local
RUN cd /opt/hackerai-local \
 && npx --yes pnpm@10.33.2 install --frozen-lockfile \
 && npm run build \
 && chmod -R go+rX /opt/hackerai-local
COPY selfhost/sandbox/start.sh /usr/local/bin/start-sandbox
USER user
WORKDIR /home/user/workspace
CMD ["bash", "/usr/local/bin/start-sandbox"]
