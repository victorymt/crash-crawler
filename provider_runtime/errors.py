"""Stable exception types shared by provider runtime layers."""


class ProviderError(RuntimeError):
    pass


class RefreshBusyError(ProviderError):
    pass


class NotLoggedInError(ProviderError):
    pass


class MissingCookieError(ProviderError):
    pass


class ParserNeedsFixtureError(ProviderError):
    pass

