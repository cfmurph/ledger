#!/usr/bin/env bash
# Puts an image that's already in Amazon ECR live: release.sh <qa|prod> <image tag>
# Waits until ECS has moved over. If the new version doesn't start, ECS keeps the old one, and this fails.
set -euo pipefail
env=$1 from=$2 name=ledger-$1

manifest() { aws ecr batch-get-image --repository-name ledger --image-ids "imageTag=$1" --query 'images[0].imageManifest' --output text; }
point() { # <tag> <manifest>: ECR refuses a tag that's already there, so skip that
  [ "$(manifest "$1")" = "$2" ] || aws ecr put-image --repository-name ledger --image-tag "$1" --image-manifest "$2" >/dev/null
}
service() { aws ecs describe-services --cluster "$name" --services "$name" --query "$1" --output text; }

new=$(manifest "$from")
[ "$new" != None ] || { echo "No image is tagged '$from'."; exit 1; }
old=$(manifest "$env")
point "$env" "$new"

if ! status=$(service 'services[0].status' 2>&1); then
  [[ $status == *ClusterNotFound* ]] || { echo "$status"; exit 1; }
  status=None
fi
if [ "$status" != ACTIVE ]; then
  echo "The image is ready. Now create the $name stack from infra/aws/app.yaml (see README)."
  exit 0
fi

id=$(aws ecs update-service --cluster "$name" --service "$name" --force-new-deployment --query 'service.deployments[?status==`PRIMARY`].id | [0]' --output text)
for _ in $(seq "${TRIES:-90}"); do
  state=$(service "services[0].deployments[?id=='$id'].rolloutState | [0]")
  case $state in
    COMPLETED)
      [ "$env" != qa ] || point qa-passed "$new" # what prod may take
      echo "$name is live."
      exit 0 ;;
    FAILED | None) break ;;
  esac
  sleep "${WAIT:-10}"
done
[ "$old" = None ] || point "$env" "$old"
echo "The new version didn't start, so $name should still be on the old one. See the $name logs in CloudWatch."
exit 1
