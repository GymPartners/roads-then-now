# Thin wrappers around pipeline.sh and docker compose.
.PHONY: pipeline force serve stop report download build

pipeline:          ## run every step, skipping what's already built
	./pipeline.sh

force:             ## rebuild everything except downloads
	./pipeline.sh --force

report:            ## file sizes, disk use, A1(M) check
	./pipeline.sh --only report

download:          ## fetch the Geofabrik history files only
	./pipeline.sh --only download

build:             ## build the processing images
	docker compose --profile pipeline build

serve:             ## start the website on :4026
	docker compose up -d web

stop:
	docker compose down
