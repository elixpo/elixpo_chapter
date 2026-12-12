"""ADC hardware abstraction backed by oreoWare.battery."""

from oreoOS import api
from oreoWare import battery


class BatteryADC(api.ADC):
    """Concrete ADC interface reading cell voltage and percentage from battery."""

    def battery_voltage(self):
        return battery.read_voltage()

    def battery_percent(self):
        return battery.read_percent()
