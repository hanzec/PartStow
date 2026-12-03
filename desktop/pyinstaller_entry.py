import multiprocessing

from partstow.main import cli


if __name__ == "__main__":
    multiprocessing.freeze_support()
    cli()
