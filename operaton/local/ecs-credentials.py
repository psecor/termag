"""Stand-in for the ECS task-role credentials endpoint, for the local run only.

ECS gives a task's containers AWS_CONTAINER_CREDENTIALS_RELATIVE_URI, and the
AWS SDK's ContainerCredentialsProvider fetches the task role's credentials from
169.254.170.2 with it. Locally, compose sets AWS_CONTAINER_CREDENTIALS_FULL_URI
to this server instead (loopback, which the SDK allows), so the image's SDK
takes the same code path it takes on Fargate. The keys are fake: the token the
JDBC wrapper signs with them is well-formed but no AWS service would accept it.
"""

import datetime
import json
from http.server import BaseHTTPRequestHandler, HTTPServer


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        expires = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=1)
        body = json.dumps({
            "AccessKeyId": "ASIALOCALFAKEKEY0000",
            "SecretAccessKey": "local-fake-secret-not-a-credential",
            "Token": "local-fake-session-token",
            "Expiration": expires.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "RoleArn": "arn:aws:iam::000000000000:role/termag-operaton-task-local",
        }).encode()
        print(f"ecs-credentials: served {self.path} to {self.client_address[0]}", flush=True)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


HTTPServer(("127.0.0.1", 51679), Handler).serve_forever()
